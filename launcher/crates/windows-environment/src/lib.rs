//! Native Windows user environment access. Registry reads preserve unexpanded strings.
#![cfg(windows)]
use std::{ffi::OsString, io, os::windows::ffi::OsStringExt};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    HWND_BROADCAST, SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_SETTINGCHANGE,
};
use winreg::{RegKey, RegValue, enums::*};

/// Explorer creates a console that closes as soon as its single process exits.
pub fn has_dedicated_console() -> bool {
    let mut processes = [0u32; 2];
    // SAFETY: the array holds the two process IDs that the API may write.
    unsafe {
        windows_sys::Win32::System::Console::GetConsoleProcessList(processes.as_mut_ptr(), 2) == 1
    }
}

pub struct UserPath {
    pub text: String,
    pub expandable: bool,
}

pub fn read() -> io::Result<Option<UserPath>> {
    read_path(RegKey::predef(HKEY_CURRENT_USER), "Environment")
}

pub fn machine_path() -> io::Result<Option<UserPath>> {
    read_path(
        RegKey::predef(HKEY_LOCAL_MACHINE),
        r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
    )
}

fn read_path(root: RegKey, key: &str) -> io::Result<Option<UserPath>> {
    let result = root
        .open_subkey(key)
        .and_then(|key| key.get_raw_value("Path"));
    let raw = match result {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        value => value?,
    };
    let (units, remainder) = raw.bytes.as_chunks::<2>();
    if !matches!(raw.vtype, REG_SZ | REG_EXPAND_SZ) || !remainder.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Unsupported user PATH registry value",
        ));
    }
    let mut words: Vec<_> = units.iter().copied().map(u16::from_le_bytes).collect();
    if words.last() == Some(&0) {
        words.pop();
    }
    let text = OsString::from_wide(&words).into_string().map_err(|_| {
        io::Error::new(io::ErrorKind::InvalidData, "User PATH is not valid Unicode")
    })?;
    if text.contains('\0') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "User PATH contains a null character",
        ));
    }
    Ok(Some(UserPath {
        text,
        expandable: raw.vtype == REG_EXPAND_SZ,
    }))
}

pub fn write(value: Option<&UserPath>) -> io::Result<()> {
    let (key, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey("Environment")?;
    match value {
        Some(path) => key.set_raw_value(
            "Path",
            &RegValue {
                vtype: if path.expandable {
                    REG_EXPAND_SZ
                } else {
                    REG_SZ
                },
                bytes: path
                    .text
                    .encode_utf16()
                    .chain(Some(0))
                    .flat_map(u16::to_le_bytes)
                    .collect(),
            },
        )?,
        None => match key.delete_value("Path") {
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            other => other?,
        },
    }
    let environment: Vec<_> = "Environment".encode_utf16().chain(Some(0)).collect();
    // SAFETY: WM_SETTINGCHANGE takes a NUL-terminated UTF-16 string which remains
    // live for this synchronous call. The optional result pointer is unused.
    unsafe {
        SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            0,
            environment.as_ptr() as isize,
            SMTO_ABORTIFHUNG,
            1000,
            std::ptr::null_mut(),
        );
    }
    Ok(())
}
