//! Pronunciación en alfabeto latino de títulos, artistas y letras: «愛してます» → «Aishitemasu».
//! No es una traducción. Todo ocurre en el dispositivo, sin red.

use serde::Deserialize;

#[derive(Deserialize)]
pub struct Item {
    pub text: String,
    /// Texto cercano (título + artista…): si ahí hay kana, los kanji sueltos son japonés.
    #[serde(default)]
    pub ctx: String,
}

/// Tope por texto: ninguna línea de letra ni título legítimo se acerca.
const MAX_CHARS: usize = 4000;

fn is_kana(c: char) -> bool {
    matches!(c, '\u{3041}'..='\u{3096}' | '\u{30A1}'..='\u{30FA}' | '\u{30FC}' | '\u{FF66}'..='\u{FF9D}')
}
fn is_han(c: char) -> bool {
    matches!(c, '\u{3400}'..='\u{4DBF}' | '\u{4E00}'..='\u{9FFF}' | '\u{F900}'..='\u{FAFF}' | '々')
}
fn is_hangul(c: char) -> bool {
    matches!(c, '\u{AC00}'..='\u{D7A3}')
}
/// Escrituras no latinas que se transcriben letra a letra (cirílico, griego, árabe, tailandés…).
fn is_other(c: char) -> bool {
    matches!(c, '\u{0370}'..='\u{1CFF}' | '\u{1F00}'..='\u{1FFF}' | '\u{3105}'..='\u{312F}')
}

/// Caracteres habituales en chino que un título japonés casi nunca lleva.
const CHINESE_ONLY: &str = "你妳们們这這吗嗎吧呢没沒说說爱谁誰让讓对吻她它哪怎么麼喜欢歡样樣个為過时时会给給听聽还還从從";

fn looks_chinese(text: &str) -> bool {
    text.chars().any(|c| CHINESE_ONLY.contains(c)) || text.contains("我的") || text.contains("的我")
}

/// `None` si el texto ya se lee en alfabeto latino.
pub fn romanize(text: &str, ctx: &str) -> Option<String> {
    if text.chars().count() > MAX_CHARS || !text.chars().any(|c| is_kana(c) || is_han(c) || is_hangul(c) || is_other(c)) {
        return None;
    }
    let kana = |s: &str| s.chars().any(is_kana);
    let han = text.chars().any(is_han);
    let japanese = kana(text) || (han && (kana(ctx) || !(looks_chinese(text) || looks_chinese(ctx))));
    let clean = text
        .split('\n')
        .map(|line| tidy(&rest(&hangul(&japanese_runs(line, japanese)))))
        .collect::<Vec<_>>()
        .join("\n");
    (!clean.trim().is_empty() && clean != text).then_some(clean)
}

/// El japonés va por tramos enteros (la lectura depende de lo que lo rodea).
fn japanese_runs(line: &str, japanese: bool) -> String {
    if !japanese {
        return line.to_owned();
    }
    let mut out = String::with_capacity(line.len());
    let mut run = String::new();
    for c in line.chars() {
        if is_kana(c) || is_han(c) {
            run.push(c);
        } else {
            flush(&mut out, &mut run);
            out.push(c);
        }
    }
    flush(&mut out, &mut run);
    out
}

/// Marca de frontera entre un tramo ya convertido y lo que venga pegado detrás.
const EDGE: char = '\u{200B}';

fn flush(out: &mut String, run: &mut String) {
    if run.is_empty() {
        return;
    }
    let Some(r) = crate::japanese::romaji(run) else {
        out.push_str(run);
        return run.clear();
    };
    if out.chars().last().is_some_and(char::is_alphanumeric) {
        out.push(' ');
    }
    out.push_str(&r);
    out.push(EDGE);
    run.clear();
}

const INITIAL: [&str; 19] = ["g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h"];
const VOWEL: [&str; 21] = [
    "a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i",
];
const FINAL: [&str; 28] = [
    "", "k", "k", "k", "n", "n", "n", "t", "l", "k", "m", "l", "l", "l", "p", "l", "m", "p", "p", "t", "t", "ng", "t", "t", "k", "t", "p", "t",
];
/// Consonante final ante vocal: pasa a la sílaba siguiente («음악» → «eumak»).
const LINKED: [&str; 28] = [
    "", "g", "kk", "ks", "n", "nj", "n", "d", "r", "lg", "lm", "lb", "ls", "lt", "lp", "r", "m", "b", "ps", "s", "ss", "ng", "j", "ch", "k", "t", "p", "",
];

/// Romanización revisada del coreano, con los enlaces entre sílabas más habituales.
fn hangul(s: &str) -> String {
    let cs: Vec<char> = s.chars().collect();
    let parts = |c: char| {
        let n = c as usize - 0xAC00;
        (n / 588, (n % 588) / 28, n % 28)
    };
    let mut out = String::with_capacity(s.len());
    for (i, &c) in cs.iter().enumerate() {
        if !is_hangul(c) {
            out.push(c);
            continue;
        }
        let (ini, vow, fin) = parts(c);
        let prev_fin = i.checked_sub(1).map(|p| cs[p]).filter(|p| is_hangul(*p)).map(|p| parts(p).2);
        // ㄹ tras ㄹ suena «ll».
        out.push_str(if ini == 5 && prev_fin == Some(8) { "l" } else { INITIAL[ini] });
        out.push_str(VOWEL[vow]);
        let next = cs.get(i + 1).copied().filter(|n| is_hangul(*n)).map(|n| parts(n).0);
        out.push_str(match next {
            Some(11) => LINKED[fin],
            // Ante ㄴ/ㅁ las oclusivas se nasalizan: «합니다» → «hamnida».
            Some(2 | 6) => match FINAL[fin] {
                "k" => "ng",
                "t" => "n",
                "p" => "m",
                f => f,
            },
            _ => FINAL[fin],
        });
    }
    out
}

/// Chino (sílaba a sílaba) y alfabetos restantes; la puntuación ancha pasa a la normal.
fn rest(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut edge = false;
    for c in s.chars() {
        if c == EDGE {
            edge = true;
            continue;
        }
        if is_han(c) {
            if out.chars().last().is_some_and(char::is_alphanumeric) {
                out.push(' ');
            }
            out.push_str(any_ascii::any_ascii_char(c).to_lowercase().trim());
            edge = true;
            continue;
        }
        if edge && c.is_alphanumeric() {
            out.push(' ');
        }
        edge = false;
        match c {
            '・' | '\u{3000}' | '～' | '〜' | '…' => out.push(' '),
            '「' | '『' => out.push_str(" \""),
            '」' | '』' => out.push_str("\" "),
            '【' => out.push_str(" ["),
            '】' => out.push_str("] "),
            '。' => out.push_str(". "),
            '、' => out.push_str(", "),
            _ if is_other(c) || is_kana(c) || matches!(c, '\u{3000}'..='\u{303F}' | '\u{FF00}'..='\u{FFEF}') => {
                out.push_str(any_ascii::any_ascii_char(c));
            }
            _ => out.push(c),
        }
    }
    out
}

fn tidy(s: &str) -> String {
    let mut out = s.split_whitespace().collect::<Vec<_>>().join(" ");
    for (a, b) in [(" ,", ","), (" .", "."), (" !", "!"), (" ?", "?"), ("( ", "("), (" )", ")"), ("[ ", "["), (" ]", "]")] {
        out = out.replace(a, b);
    }
    let mut done = false;
    out.trim()
        .chars()
        .flat_map(|c| {
            if !done && c.is_alphabetic() {
                done = true;
                c.to_uppercase().collect::<Vec<_>>()
            } else {
                vec![c]
            }
        })
        .collect()
}

#[tauri::command]
pub async fn romanize_texts(items: Vec<Item>) -> Vec<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || items.iter().take(2000).map(|i| romanize(&i.text, &i.ctx)).collect())
        .await
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(s: &str) -> String {
        romanize(s, "").unwrap_or_else(|| "-".into())
    }

    #[test]
    fn japanese_reads_words_in_context() {
        for (text, want) in [
            ("愛してます。", "Aishitemasu."),
            ("愛しています", "Aishiteimasu"),
            ("今日はどこへ行こう", "Kyou wa doko e ikou"),
            ("行っちゃった", "Itchatta"),
            ("お母さん", "Okaasan"),
            ("恋愛サーキュレーション", "Ren'ai saakyureeshon"),
            ("夜に駆ける", "Yoru ni kakeru"),
            ("君の名は", "Kimi no na wa"),
            ("ずっと真夜中でいいのに。", "Zutto mayonaka de ii noni."),
            ("僕らはまだ夢を見ていたい", "Bokura wa mada yume o miteitai"),
            ("米津玄師", "Yonezu kenshi"),
            ("前前前世 (movie ver.)", "Zenzenzense (movie ver.)"),
            ("Lemon レモン", "Lemon remon"),
            ("晴天", "Seiten"),
            ("人々", "Hitobito"),
            ("行きました\n何もない", "Ikimashita\nNani mo nai"),
            ("YOASOBI「アイドル」 Official Music Video", "YOASOBI \"aidoru\" Official Music Video"),
            ("【MV】夢、時々…「朝」", "[MV] yume, tokidoki \"asa\""),
        ] {
            println!("{text} → {}", r(text));
            assert_eq!(r(text), want, "{text}");
        }
    }

    #[test]
    fn other_scripts() {
        for (text, want) in [
            ("안녕하세요", "Annyeonghaseyo"),
            ("사랑합니다", "Saranghamnida"),
            ("음악", "Eumak"),
            ("你好", "Ni hao"),
            ("月亮代表我的心", "Yue liang dai biao wo de xin"),
            ("Группа крови", "Gruppa krovi"),
            ("Ελλάδα", "Ellada"),
        ] {
            assert_eq!(r(text), want, "{text}");
        }
    }

    #[test]
    fn latin_text_is_left_alone() {
        for t in ["Hello", "Ñandú — canción", "", "123 ♪", "«¿Qué?» 🎵"] {
            assert_eq!(romanize(t, ""), None, "{t}");
        }
    }

    #[test]
    fn context_decides_between_japanese_and_chinese() {
        assert_eq!(romanize("愛", "レモン 愛").as_deref(), Some("Ai"));
        assert_eq!(romanize("晴天", "晴天 你的歌").as_deref(), Some("Qing tian"));
    }
}
