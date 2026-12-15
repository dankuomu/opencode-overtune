//! A session's title changing under you (the server's rename a few seconds into a turn, or the
//! generated title arriving): the new title wipes in from the top, the old one leaves in place
//! and the row's width springs (official `packages/ui/src/components/text-reveal.css` uses the
//! same top-to-bottom mask wipe; the TUI's `title-shimmer` uses the 450 ms arrival wipe).

use rune::{Color, Edge, El, Spring, SpringPair, TextStyle, Transition, text};
use rune_knobs::Knobs;
use unicode_segmentation::UnicodeSegmentation;

/// The crossfade spring duration in seconds.
pub const TITLE_SPEED: f32 = 0.35;

/// First `ceil(graphemes * fraction)` Unicode extended grapheme clusters of `title`, at least
/// one cluster for non-empty text. Splitting by grapheme keeps combining marks and ZWJ emoji
/// intact while the prefix grows in.
pub fn prefix(title: &str, fraction: f64) -> String {
    if title.is_empty() {
        return String::new();
    }
    let fraction = fraction.clamp(0.0, 1.0);
    if fraction >= 1.0 {
        return title.to_owned();
    }
    let count = title.graphemes(true).count();
    if count <= 1 {
        return title.to_owned();
    }
    let shown = ((count as f64 * fraction).ceil() as usize).clamp(1, count);
    match title.grapheme_indices(true).nth(shown) {
        Some((at, _)) => title[..at].to_owned(),
        None => title.to_owned(),
    }
}

/// `title`, keyed under `key`, revealing when renamed or generated.
pub fn title(_k: &Knobs, key: &str, title: String, font: TextStyle, color: Color, reduced_motion: bool) -> El {
    let node = text(title.clone()).key(format!("{key}:{title}")).font(font).color(color).truncate_fade();
    if reduced_motion {
        return node.transition(Transition::none());
    }
    let spring = Spring::new(TITLE_SPEED, 0.0);
    // Keyed by the words, so a generated title is a new node: the old one leaves in place while
    // the row's width springs, and the new one wipes in over it.
    let tr = Transition::reveal(Edge::Top)
        .combined(Transition::blur_replace())
        .springs(SpringPair::new(spring, Spring::new(spring.duration * 0.8, 0.0)));
    node.transition(tr)
}
