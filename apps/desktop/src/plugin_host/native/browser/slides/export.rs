use std::collections::BTreeMap;
use std::io::{Cursor, Write};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Deserialize;

#[derive(Deserialize)]
struct Deck {
    images: Vec<String>,
    parts: Option<BTreeMap<String, String>>,
}

pub(super) fn encode(input: &str) -> Option<Vec<u8>> {
    if input.len() > 32 << 20 {
        return None;
    }
    let deck: Deck = serde_json::from_str(input).ok()?;
    if !(1..=512).contains(&deck.images.len()) {
        return None;
    }
    let mut images = Vec::new();
    for data in deck.images {
        let bytes = STANDARD.decode(data).ok()?;
        let (w, h) = image::ImageReader::with_format(Cursor::new(&bytes), image::ImageFormat::Jpeg)
            .into_dimensions()
            .ok()?;
        if w == 0 || h == 0 || w > 4096 || h > 4096 {
            return None;
        }
        images.push((bytes, w, h));
    }
    if let Some(parts) = deck.parts {
        let mut files = BTreeMap::new();
        for (path, xml) in parts {
            if path.len() > 128
                || path.contains("..")
                || path.starts_with('/')
                || !path
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"/._[]-".contains(&b))
                || !(path.ends_with(".xml") || path.ends_with(".rels"))
            {
                return None;
            }
            files.insert(path, xml.into_bytes());
        }
        for (i, (bytes, _, _)) in images.into_iter().enumerate() {
            files.insert(format!("ppt/media/slide{}.jpg", i + 1), bytes);
        }
        return crate::workspace::system::export_logs::zip_files(
            files
                .iter()
                .map(|(name, data)| (name.as_str(), data.as_slice())),
        )
        .ok();
    }
    pdf(images).ok()
}

fn pdf(images: Vec<(Vec<u8>, u32, u32)>) -> std::io::Result<Vec<u8>> {
    let mut out = b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n".to_vec();
    let mut offsets = vec![out.len()];
    writeln!(out, "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj")?;
    offsets.push(out.len());
    write!(
        out,
        "2 0 obj << /Type /Pages /Count {} /Kids [",
        images.len()
    )?;
    for i in 0..images.len() {
        write!(out, "{} 0 R ", 3 + i * 3)?;
    }
    writeln!(out, "] >> endobj")?;
    for (bytes, w, h) in images {
        let id = offsets.len() + 1;
        offsets.push(out.len());
        writeln!(
            out,
            "{id} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 960 540] /Resources << /XObject << /S {} 0 R >> >> /Contents {} 0 R >> endobj",
            id + 2,
            id + 1
        )?;
        offsets.push(out.len());
        let draw = "q 960 0 0 540 0 0 cm /S Do Q";
        writeln!(
            out,
            "{} 0 obj << /Length {} >> stream\n{draw}\nendstream\nendobj",
            id + 1,
            draw.len()
        )?;
        offsets.push(out.len());
        writeln!(
            out,
            "{} 0 obj << /Type /XObject /Subtype /Image /Width {w} /Height {h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length {} >> stream",
            id + 2,
            bytes.len()
        )?;
        out.extend_from_slice(&bytes);
        writeln!(out, "\nendstream\nendobj")?;
    }
    let start = out.len();
    let count = offsets.len() + 1;
    writeln!(out, "xref\n0 {count}\n0000000000 65535 f ")?;
    for offset in offsets {
        writeln!(out, "{offset:010} 00000 n ")?;
    }
    writeln!(
        out,
        "trailer << /Size {count} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF"
    )?;
    Ok(out)
}
