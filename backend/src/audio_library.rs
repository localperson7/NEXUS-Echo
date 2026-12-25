//! Private, durable host storage. Names are labels; only generated IDs select files.
use crate::audio::{probe_duration, AudioError, Format};
use serde_json::{json, Value};
use std::{
    fs::{self, DirBuilder, File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
};

pub(crate) const DEFAULT_LIMIT: usize = 20 * 1024 * 1024;
const LIBRARY_LIMIT: u64 = 256 * 1024 * 1024;
const MAX_ITEMS: usize = 256;
const SOURCE: &str = "audio";
const META: &str = "metadata.json";

#[derive(Clone)]
pub(crate) struct Item {
    pub id: String,
    pub name: String,
    pub size: u64,
    pub format: Format,
    pub duration_ms: u64,
}

impl Item {
    pub fn json(&self) -> Value {
        json!({"id": self.id, "name": self.name, "size": self.size, "format": self.format.id(), "duration_ms": self.duration_ms})
    }
}

#[derive(Default)]
pub(crate) struct Library {
    lock: Mutex<()>,
    upload: Mutex<()>,
}

pub(crate) fn default_directory() -> Option<PathBuf> {
    std::env::var_os("XDG_DATA_HOME")
        .filter(|p| Path::new(p).is_absolute())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .filter(|p| Path::new(p).is_absolute())
                .map(|p| PathBuf::from(p).join(".local/share"))
        })
        .map(|base| base.join("alice-nexus/audio"))
}

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8] = b"0123456789abcdef";
    let mut text = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        text.push(char::from(DIGITS[usize::from(byte >> 4)]));
        text.push(char::from(DIGITS[usize::from(byte & 15)]));
    }
    text
}

pub(crate) fn unhex(text: &str) -> Option<Vec<u8>> {
    if !text.is_ascii() || text.len() & 1 != 0 {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok())
        .collect()
}

pub(crate) fn upload_name(encoded: &str) -> Option<String> {
    let mut decoded = Vec::new();
    let mut bytes = encoded.bytes();
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let h = char::from(bytes.next()?).to_digit(16)?;
            let l = char::from(bytes.next()?).to_digit(16)?;
            decoded.push((16 * h + l) as u8);
        } else {
            decoded.push(byte);
        }
        if decoded.len() > 255 {
            return None;
        }
    }
    let name = String::from_utf8(decoded).ok()?;
    (!name.trim().is_empty() && !name.contains(['/', '\\']) && !name.chars().any(char::is_control))
        .then_some(name)
}

fn new_id() -> Result<String, AudioError> {
    let mut bytes = [0; 16];
    File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut bytes))
        .map_err(|_| AudioError::Storage)?;
    Ok(hex(&bytes))
}

fn private_meta(path: &Path) -> Result<fs::Metadata, AudioError> {
    let meta = fs::symlink_metadata(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            AudioError::NotFound
        } else {
            AudioError::Storage
        }
    })?;
    // Linux backend. Avoid following links or using a group/world-accessible library.
    let uid = fs::metadata("/proc/self")
        .map_err(|_| AudioError::Storage)?
        .uid();
    if meta.uid() != uid || meta.mode() & 0o077 != 0 || meta.file_type().is_symlink() {
        return Err(AudioError::Storage);
    }
    Ok(meta)
}

fn private_dir(path: &Path, create: bool) -> Result<(), AudioError> {
    if create {
        DirBuilder::new()
            .mode(0o700)
            .recursive(true)
            .create(path)
            .map_err(|_| AudioError::Storage)?;
    }
    if !private_meta(path)?.is_dir() {
        return Err(AudioError::Storage);
    }
    Ok(())
}

fn source_path(root: &Path, id: &str) -> Result<PathBuf, AudioError> {
    if !valid_id(id) {
        return Err(AudioError::NotFound);
    }
    private_dir(root, false)?;
    let dir = root.join(id);
    private_dir(&dir, false)?;
    let path = dir.join(SOURCE);
    if !private_meta(&path)?.is_file() {
        return Err(AudioError::Storage);
    }
    Ok(path)
}

fn read_item(root: &Path, id: &str) -> Result<(Item, PathBuf), AudioError> {
    let source = source_path(root, id)?;
    let meta = root.join(id).join(META);
    let file = private_meta(&meta)?;
    if !file.is_file() || file.len() > 4096 {
        return Err(AudioError::Storage);
    }
    let raw = fs::read(meta).map_err(|_| AudioError::Storage)?;
    let data: Value = serde_json::from_slice(&raw).map_err(|_| AudioError::Storage)?;
    let item = Item {
        id: id.to_owned(),
        name: data["name"].as_str().ok_or(AudioError::Storage)?.to_owned(),
        size: private_meta(&source)?.len(),
        duration_ms: data["duration_ms"]
            .as_u64()
            .filter(|n| *n > 0 && *n <= 3_600_000)
            .ok_or(AudioError::Storage)?,
        format: data["format"]
            .as_str()
            .and_then(Format::parse)
            .ok_or(AudioError::Storage)?,
    };
    Ok((item, source))
}

fn list_items(root: &Path) -> Result<Vec<Item>, AudioError> {
    match private_dir(root, false) {
        Ok(()) => (),
        Err(AudioError::NotFound) => return Ok(Vec::new()),
        Err(error) => return Err(error),
    }
    let mut items = Vec::new();
    for entry in fs::read_dir(root).map_err(|_| AudioError::Storage)? {
        let name = entry.map_err(|_| AudioError::Storage)?.file_name();
        if let Some(id) = name.to_str().filter(|id| valid_id(id)) {
            // A concurrently deleted item is already absent from the library.
            match read_item(root, id) {
                Ok((item, _)) => items.push(item),
                Err(AudioError::NotFound) => (),
                Err(error) => return Err(error),
            }
        }
    }
    items.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(items)
}

fn write_new(path: &Path, bytes: &[u8]) -> Result<(), AudioError> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .map_err(|_| AudioError::Storage)?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|_| AudioError::Storage)
}

impl Library {
    pub fn begin_upload(&self) -> Result<MutexGuard<'_, ()>, AudioError> {
        self.upload.try_lock().map_err(|_| AudioError::Busy)
    }

    pub fn list(&self, root: &Path) -> Result<Vec<Item>, AudioError> {
        let _guard = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        list_items(root)
    }

    pub fn save(&self, root: &Path, name: String, bytes: &[u8]) -> Result<Item, AudioError> {
        let format = Format::detect(&bytes[..bytes.len().min(512)]).ok_or(AudioError::Invalid)?;
        let _guard = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        let items = list_items(root)?;
        let size = bytes.len() as u64;
        if items.len() >= MAX_ITEMS
            || items
                .iter()
                .map(|item| item.size)
                .sum::<u64>()
                .saturating_add(size)
                > LIBRARY_LIMIT
        {
            return Err(AudioError::Quota);
        }
        private_dir(root, true)?;
        let id = new_id()?;
        let temp = root.join(format!(".upload-{id}"));
        DirBuilder::new()
            .mode(0o700)
            .create(&temp)
            .map_err(|_| AudioError::Storage)?;
        let result = (|| {
            let path = temp.join(SOURCE);
            write_new(&path, bytes)?;
            let duration_ms = probe_duration(&path, format)?;
            let item = Item {
                id: id.clone(),
                name,
                size,
                format,
                duration_ms,
            };
            write_new(&temp.join(META), item.json().to_string().as_bytes())?;
            fs::rename(&temp, root.join(&id)).map_err(|_| AudioError::Storage)?;
            Ok(item)
        })();
        if result.is_err() {
            let _ = fs::remove_dir_all(&temp);
        }
        result
    }

    pub fn open(&self, root: &Path, id: &str) -> Result<(Item, File), AudioError> {
        let _guard = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        let (item, path) = read_item(root, id)?;
        let file = File::open(path).map_err(|_| AudioError::Storage)?;
        Ok((item, file))
    }

    pub fn delete(&self, root: &Path, id: &str) -> Result<(), AudioError> {
        let _guard = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        source_path(root, id)?;
        let removed = root.join(format!(".deleted-{}", new_id()?));
        fs::rename(root.join(id), &removed).map_err(|_| AudioError::Storage)?;
        fs::remove_dir_all(removed).map_err(|_| AudioError::Storage)
    }
}
