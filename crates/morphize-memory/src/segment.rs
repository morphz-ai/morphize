use icu_segmenter::WordSegmenter;
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;

pub const RECALL_SEGMENTER: &str = "icu4x-word-auto-2";

pub fn normalize_recall_text(raw: &str) -> String {
    raw.nfkc()
        .collect::<String>()
        .to_lowercase()
}

pub fn segment_recall_terms(raw: &str) -> Vec<String> {
    let normalized = normalize_recall_text(raw);
    if normalized.is_empty() {
        return Vec::new();
    }
    let segmenter = WordSegmenter::new_auto(Default::default());
    let boundaries = segmenter.segment_str(&normalized).collect::<Vec<_>>();
    boundaries
        .windows(2)
        .map(|w| &normalized[w[0]..w[1]])
        .filter(|term| term.chars().any(char::is_alphanumeric))
        .map(str::to_string)
        .collect()
}

pub fn segment_recall_text(raw: &str) -> String {
    segment_recall_terms(raw).join(" ")
}

pub fn recall_phrase_request(query: &str) -> (&str, bool) {
    let trimmed = query.trim();
    match trimmed
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
    {
        Some(inner) if !inner.trim().is_empty() => (inner, true),
        _ => (trimmed, false),
    }
}

pub fn sqlite_fts_query(terms: &[String], phrase: bool) -> String {
    let escape = |t: &String| t.replace('"', "\"\"");
    if phrase {
        return format!(
            "\"{}\"",
            terms.iter().map(escape).collect::<Vec<_>>().join(" ")
        );
    }
    let mut seen = HashSet::new();
    terms
        .iter()
        .filter(|term| seen.insert(term.as_str()))
        .map(|term| format!("\"{}\"", escape(term)))
        .collect::<Vec<_>>()
        .join(" OR ")
}

pub fn truncate_preview(raw: &str, max_chars: usize) -> String {
    let chars: Vec<char> = raw.chars().collect();
    if chars.len() <= max_chars {
        raw.to_string()
    } else {
        let mut s: String = chars.into_iter().take(max_chars.saturating_sub(3)).collect();
        s.push_str("...");
        s
    }
}

pub fn recall_match_preview(raw: &str, terms: &[String], max_chars: usize) -> String {
    if terms.is_empty() || raw.chars().count() <= max_chars {
        return truncate_preview(raw, max_chars);
    }
    let lower = normalize_recall_text(raw);
    if let Some(byte_pos) = terms.iter().filter_map(|t| lower.find(t)).min() {
        let char_pos = lower[..byte_pos].chars().count();
        let start_char = char_pos.saturating_sub(max_chars / 3);
        let snippet: String = raw.chars().skip(start_char).take(max_chars).collect();
        if start_char > 0 {
            return format!("...{snippet}");
        }
        return truncate_preview(&snippet, max_chars);
    }
    truncate_preview(raw, max_chars)
}
