pub fn configure(action: &str) -> Result<String, String> {
    if !["install", "remove"].contains(&action) {
        return Err("Unknown context menu action.".into());
    }
    #[cfg(windows)]
    {
        let mut executable = std::env::current_exe().map_err(|e| e.to_string())?;
        if cfg!(debug_assertions) && action == "install" {
            executable = executable
                .parent()
                .and_then(|p| p.parent())
                .ok_or("Cannot locate the release build.")?
                .join("release")
                .join("encoder-helper.exe");
            if !executable.is_file() {
                return Err("Build the standalone app with npm run desktop first, then add the context menu.".into());
            }
        }
        let script = include_str!("../../scripts/WindowsContextMenu.ps1");
        let script = format!(
            "& {{\n{script}\n}} -Action '{action}' -Executable '{}'",
            executable.to_string_lossy().replace('\'', "''")
        );
        let output = crate::media::command("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                &script,
            ])
            .output()
            .map_err(|e| e.to_string())?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).into_owned());
        }
        Ok(String::from_utf8_lossy(&output.stdout).trim().into())
    }
    #[cfg(not(windows))]
    {
        Err("Explorer integration is available on Windows.".into())
    }
}
