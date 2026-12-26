//! Lectura de texto japonés: segmenta con IPADIC (Viterbi, como MeCab) y pasa a romaji.
//!
//! El diccionario va dentro de la app (`data/japanese.dict.br`, ~2 MB; lo genera
//! `scripts/build-japanese-dict.mjs`) y solo se descomprime la primera vez que hace falta.

use std::io::Read;
use std::sync::OnceLock;

static PACKED: &[u8] = include_bytes!("../data/japanese.dict.br");

/// Clases de contexto (las mismas que escribe el generador).
mod class {
    pub const VERB: u8 = 1;
    pub const AUX: u8 = 2;
    pub const CONN: u8 = 3;
    pub const DEPENDENT: u8 = 4;
    pub const SUFFIX: u8 = 5;
    pub const PREFIX: u8 = 6;
}

struct Dict {
    /// Superficies ordenadas, una detrás de otra; `at[i]..at[i + 1]` es la i-ésima.
    text: Vec<u8>,
    at: Vec<u32>,
    id: Vec<u16>,
    cost: Vec<i16>,
    /// Lecturas (un byte por kana: código − 0x30A0). `None` = se lee como se escribe.
    reads: Vec<u8>,
    read_at: Vec<u32>,
    read_len: Vec<u8>,
    classes: Vec<u8>,
    matrix: Vec<i16>,
    side: usize,
    /// (contexto, coste) de palabras desconocidas: kanji, hiragana, katakana, otras.
    unknown: [(u16, i32); 4],
}

fn dict() -> Option<&'static Dict> {
    static DICT: OnceLock<Option<Dict>> = OnceLock::new();
    DICT.get_or_init(|| {
        let d = load();
        if d.is_none() {
            crate::applog!("[romaji] el diccionario japonés no se pudo leer");
        }
        d
    })
    .as_ref()
}

fn load() -> Option<Dict> {
    let mut raw = Vec::with_capacity(9_000_000);
    brotli::Decompressor::new(PACKED, 64 * 1024).read_to_end(&mut raw).ok()?;
    let mut p = 0usize;
    let mut take = |n: usize| {
        let s = raw.get(p..p + n)?;
        p += n;
        Some(s)
    };
    if take(4)? != b"MJD1" {
        return None;
    }
    let int = |b: &[u8]| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize;
    let (n, side, ids, surf_len, read_total) = (int(take(4)?), int(take(4)?), int(take(4)?), int(take(4)?), int(take(4)?));
    let mut unknown = [(0u16, 0i32); 4];
    for u in &mut unknown {
        let id = int(take(4)?) - 32768;
        *u = (id as u16, int(take(4)?) as i32 - 32768);
    }
    let classes = take(ids)?.to_vec();
    let (shared, rest, surf) = (take(n)?, take(n)?, take(surf_len)?);
    let (ids_b, costs_b, read_len) = (take(n * 2)?, take(n * 2)?, take(n)?.to_vec());
    let reads = take(read_total)?.to_vec();
    let mat = take(side * side * 2)?;

    let mut text: Vec<u8> = Vec::with_capacity(surf_len * 3);
    let mut at = Vec::with_capacity(n + 1);
    at.push(0u32);
    let (mut from, mut prev) = (0usize, 0usize);
    for i in 0..n {
        let start = text.len();
        text.extend_from_within(prev..prev + shared[i] as usize);
        text.extend_from_slice(surf.get(from..from + rest[i] as usize)?);
        from += rest[i] as usize;
        prev = start;
        at.push(text.len() as u32);
    }
    let mut read_at = Vec::with_capacity(n);
    let mut r = 0u32;
    for &l in &read_len {
        read_at.push(r);
        r += if l == 255 { 0 } else { u32::from(l) };
    }
    let word = |b: &[u8], i: usize, n: usize| u16::from(b[i]) | (u16::from(b[n + i]) << 8);
    let cells = side * side;
    let mut matrix = vec![0i16; cells];
    for i in 0..cells {
        let above = if i >= side { matrix[i - side] } else { 0 };
        matrix[i] = above.wrapping_add(word(mat, i, cells) as i16);
    }
    Some(Dict {
        id: (0..n).map(|i| word(ids_b, i, n)).collect(),
        cost: (0..n).map(|i| (i32::from(word(costs_b, i, n)) - 32768) as i16).collect(),
        text,
        at,
        reads,
        read_at,
        read_len,
        classes,
        matrix,
        side,
        unknown,
    })
}

impl Dict {
    fn surface(&self, i: usize) -> &[u8] {
        &self.text[self.at[i] as usize..self.at[i + 1] as usize]
    }

    /// Entradas del diccionario que son prefijo de `s`: (entrada, bytes).
    fn prefixes(&self, s: &str, mut found: impl FnMut(usize, usize)) {
        let (mut lo, mut hi) = (0usize, self.id.len());
        for (pos, c) in s.char_indices() {
            let end = pos + c.len_utf8();
            let want = &s.as_bytes()[..end];
            let cut = |i: usize| {
                let b = self.surface(i);
                &b[..b.len().min(end)]
            };
            lo += partition(lo, hi, |i| cut(i) < want);
            hi = lo + partition(lo, hi, |i| cut(i) <= want);
            if lo >= hi {
                return;
            }
            let mut i = lo;
            while i < hi && self.surface(i).len() == end {
                found(i, end);
                i += 1;
            }
        }
    }

    fn reading(&self, i: usize) -> Option<String> {
        let l = self.read_len[i];
        if l == 255 || l == 0 {
            return None;
        }
        let from = self.read_at[i] as usize;
        Some(self.reads[from..from + l as usize].iter().filter_map(|b| char::from_u32(0x30A0 + u32::from(*b))).collect())
    }
}

/// Cuántos elementos de `lo..hi` cumplen `f` (que es cierta solo al principio).
fn partition(lo: usize, hi: usize, f: impl Fn(usize) -> bool) -> usize {
    let (mut a, mut b) = (lo, hi);
    while a < b {
        let m = (a + b) / 2;
        if f(m) { a = m + 1 } else { b = m }
    }
    a - lo
}

fn kind(c: char) -> usize {
    match c {
        '\u{4E00}'..='\u{9FFF}' | '\u{3400}'..='\u{4DBF}' | '\u{F900}'..='\u{FAFF}' | '々' => 0,
        '\u{3041}'..='\u{309F}' => 1,
        '\u{30A1}'..='\u{30FF}' => 2,
        _ => 3,
    }
}

/// Nombres y títulos muy conocidos cuya lectura no sale de ningún diccionario general.
const FIXED: &[(&str, &str)] = &[
    ("米津玄師", "ヨネヅ ケンシ"), ("紅蓮華", "グレンゲ"), ("千本桜", "センボンザクラ"), ("前前前世", "ゼンゼンゼンセ"),
    ("初音ミク", "ハツネ ミク"), ("鏡音", "カガミネ"), ("巡音", "メグリネ"), ("椎名林檎", "シーナ リンゴ"), ("藤井風", "フジイ カゼ"),
    ("久石譲", "ヒサイシ ジョー"), ("優里", "ユーリ"), ("星野源", "ホシノ ゲン"), ("菅田将暉", "スダ マサキ"), ("宇多田", "ウタダ"),
    ("緑黄色社会", "リョクオーショク シャカイ"), ("東京事変", "トーキョー ジヘン"), ("凛として時雨", "リン ト シテ シグレ"), ("うっせぇわ", "ウッセーワ"),
];

struct Node {
    fixed: Option<&'static str>,
    start: usize,
    end: usize,
    id: u16,
    entry: Option<usize>,
    total: i32,
    back: usize,
}

/// Un tramo de kana y kanji → palabras en romaji separadas por espacios.
pub fn romaji(s: &str) -> Option<String> {
    let d = dict()?;
    let mut nodes = vec![Node { fixed: None, start: 0, end: 0, id: 0, entry: None, total: 0, back: 0 }];
    let mut ending: Vec<Vec<usize>> = vec![Vec::new(); s.len() + 1];
    ending[0].push(0);
    for (start, c) in s.char_indices() {
        if ending[start].is_empty() {
            continue;
        }
        let mut add = |entry: Option<usize>, end: usize, id: u16, cost: i32, fixed: Option<&'static str>| {
            let (total, back) = ending[start]
                .iter()
                .map(|&p| (nodes[p].total + i32::from(d.matrix[nodes[p].id as usize * d.side + id as usize]), p))
                .min()
                .unwrap_or_default();
            nodes.push(Node { fixed, start, end, id, entry, total: total + cost, back });
            ending[end].push(nodes.len() - 1);
        };
        let mut any = false;
        d.prefixes(&s[start..], |i, len| {
            any = true;
            add(Some(i), start + len, d.id[i], i32::from(d.cost[i]), None);
        });
        // Palabras desconocidas: un katakana seguido es una sola palabra; lo demás, letra a letra.
        let k = kind(c);
        let run = s[start..].chars().take_while(|x| kind(*x) == k).map(char::len_utf8).sum::<usize>();
        let (id, cost) = d.unknown[k];
        if k == 2 {
            add(None, start + run, id, cost, None);
        }
        if !any {
            add(None, start + c.len_utf8(), id, cost + 4000, None);
        }
        for (surface, read) in FIXED.iter().filter(|(f, _)| s[start..].starts_with(f)) {
            add(None, start + surface.len(), d.unknown[0].0, -20_000, Some(read));
        }
    }
    let mut at = *ending[s.len()].iter().min_by_key(|&&n| nodes[n].total + i32::from(d.matrix[nodes[n].id as usize * d.side]))?;
    let mut path = Vec::new();
    while at != 0 {
        path.push(at);
        at = nodes[at].back;
    }

    // Las terminaciones van pegadas a su verbo: 愛し・て・ます → «aishitemasu».
    let mut words: Vec<String> = Vec::new();
    let mut before = 0u8;
    for &n in path.iter().rev() {
        let node = &nodes[n];
        let surface = &s[node.start..node.end];
        let read = node.fixed.map(str::to_owned).or_else(|| node.entry.and_then(|e| d.reading(e))).unwrap_or_else(|| surface.to_owned());
        let c = node.entry.map_or(0, |_| d.classes[node.id as usize]);
        let verbal = matches!(before, class::VERB | class::AUX | class::DEPENDENT | class::CONN);
        let glued = match c {
            class::AUX => verbal && !matches!(surface, "だ" | "です" | "だろ" | "でしょ" | "なら" | "らしい"),
            class::CONN => verbal && matches!(surface, "て" | "で" | "ば" | "ちゃ" | "じゃ" | "たり" | "だり" | "ても" | "でも" | "つつ"),
            class::DEPENDENT => verbal,
            class::SUFFIX => before != 0,
            _ => false,
        } || before == class::PREFIX;
        match words.last_mut() {
            Some(w) if glued => w.push_str(&read),
            _ => words.push(read),
        }
        // «真夜中で・いい»: un auxiliar suelto no abre un grupo verbal.
        before = if c == class::AUX && !glued { 0 } else { c };
    }
    Some(words.iter().map(|w| kana_to_romaji(w)).collect::<Vec<_>>().join(" "))
}

#[rustfmt::skip]
const KANA: &[(&str, &str)] = &[
    ("キャ","kya"),("キュ","kyu"),("キョ","kyo"),("シャ","sha"),("シュ","shu"),("ショ","sho"),("シェ","she"),
    ("チャ","cha"),("チュ","chu"),("チョ","cho"),("チェ","che"),("ニャ","nya"),("ニュ","nyu"),("ニョ","nyo"),
    ("ヒャ","hya"),("ヒュ","hyu"),("ヒョ","hyo"),("ミャ","mya"),("ミュ","myu"),("ミョ","myo"),
    ("リャ","rya"),("リュ","ryu"),("リョ","ryo"),("ギャ","gya"),("ギュ","gyu"),("ギョ","gyo"),
    ("ジャ","ja"),("ジュ","ju"),("ジョ","jo"),("ジェ","je"),("ビャ","bya"),("ビュ","byu"),("ビョ","byo"),
    ("ピャ","pya"),("ピュ","pyu"),("ピョ","pyo"),("ファ","fa"),("フィ","fi"),("フェ","fe"),("フォ","fo"),("フュ","fyu"),
    ("ウィ","wi"),("ウェ","we"),("ウォ","wo"),("ヴァ","va"),("ヴィ","vi"),("ヴェ","ve"),("ヴォ","vo"),
    ("ティ","ti"),("ディ","di"),("トゥ","tu"),("ドゥ","du"),("デュ","dyu"),("テュ","tyu"),("ツァ","tsa"),("ツィ","tsi"),("ツェ","tse"),("ツォ","tso"),
    ("クァ","kwa"),("クィ","kwi"),("クェ","kwe"),("クォ","kwo"),("グァ","gwa"),("イェ","ye"),
    ("ア","a"),("イ","i"),("ウ","u"),("エ","e"),("オ","o"),("カ","ka"),("キ","ki"),("ク","ku"),("ケ","ke"),("コ","ko"),
    ("サ","sa"),("シ","shi"),("ス","su"),("セ","se"),("ソ","so"),("タ","ta"),("チ","chi"),("ツ","tsu"),("テ","te"),("ト","to"),
    ("ナ","na"),("ニ","ni"),("ヌ","nu"),("ネ","ne"),("ノ","no"),("ハ","ha"),("ヒ","hi"),("フ","fu"),("ヘ","he"),("ホ","ho"),
    ("マ","ma"),("ミ","mi"),("ム","mu"),("メ","me"),("モ","mo"),("ヤ","ya"),("ユ","yu"),("ヨ","yo"),
    ("ラ","ra"),("リ","ri"),("ル","ru"),("レ","re"),("ロ","ro"),("ワ","wa"),("ヰ","i"),("ヱ","e"),("ヲ","o"),
    ("ガ","ga"),("ギ","gi"),("グ","gu"),("ゲ","ge"),("ゴ","go"),("ザ","za"),("ジ","ji"),("ズ","zu"),("ゼ","ze"),("ゾ","zo"),
    ("ダ","da"),("ヂ","ji"),("ヅ","zu"),("デ","de"),("ド","do"),("バ","ba"),("ビ","bi"),("ブ","bu"),("ベ","be"),("ボ","bo"),
    ("パ","pa"),("ピ","pi"),("プ","pu"),("ペ","pe"),("ポ","po"),("ヴ","vu"),
    ("ァ","a"),("ィ","i"),("ゥ","u"),("ェ","e"),("ォ","o"),("ャ","ya"),("ュ","yu"),("ョ","yo"),("ヮ","wa"),("ヵ","ka"),("ヶ","ka"),
];

/// Hepburn sin marcas de vocal larga (se escribe la vocal doble, como al teclear).
fn kana_to_romaji(word: &str) -> String {
    let kata: String = word
        .chars()
        .map(|c| if ('\u{3041}'..='\u{3096}').contains(&c) { char::from_u32(c as u32 + 0x60).unwrap_or(c) } else { c })
        .collect();
    let mut out = String::new();
    let mut double = false;
    let mut n_before = false;
    let mut rest = kata.as_str();
    while let Some(c) = rest.chars().next() {
        let mut len = c.len_utf8();
        if c == 'ッ' {
            double = true;
        } else if c == 'ン' {
            out.push('n');
        } else if c == 'ー' {
            if let Some(v) = out.chars().last().filter(|v| "aeiou".contains(*v)) {
                out.push(v);
            }
        } else if let Some((k, r)) = KANA.iter().find(|(k, _)| rest.starts_with(k)) {
            if double {
                // «っち» es «tchi».
                out.push_str(if r.starts_with("ch") { "t" } else if r.starts_with(['a', 'i', 'u', 'e', 'o']) { "" } else { &r[..1] });
            } else if n_before && r.starts_with(['a', 'i', 'u', 'e', 'o', 'y']) {
                out.push('\'');
            }
            out.push_str(r);
            double = false;
            len = k.len();
        } else {
            out.push(c); // kanji sin lectura: lo resuelve la transcripción general
        }
        n_before = c == 'ン';
        rest = &rest[len..];
    }
    out
}
