// Instalador da Jam para PC: confere o Spotify, instala o Spicetify, baixa a extensão e aplica.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter};

// Servidor da Jam embutido na compilação (JAM_SERVER=https://seu.dominio, ver deploy/build-installer.ps1).
// Sem ele (código do GitHub), o instalador pede o endereço na primeira vez e guarda em server.txt.
const BUILT_IN_SERVER: Option<&str> = option_env!("JAM_SERVER");
// Acima disso o aviso aparece (certificados HTTPS começam a falhar com horas de diferença; 2 min já
// indica relógio sem sincronizar).
const CLOCK_WARN_SECS: f64 = 120.0;
const SPICETIFY_FALLBACK: &str = "2.46.7";
const SPOTIFY_DOWNLOAD: &str = "https://www.spotify.com/br-pt/download/windows/";
// Instalador oficial (sempre baixa a versão mais nova). Só roda se a assinatura for da Spotify AB.
const SPOTIFY_SETUP: &str = "https://download.scdn.co/SpotifySetup.exe";
// Cópia da extensão dentro do .exe, usada se o servidor estiver fora do ar.
const EMBEDDED_JAM: &str = include_str!("../../../extension/jam.js");
// Página própria da Jam dentro do Spotify (custom app "jam-pc", rota /jam-pc).
const APP_NAME: &str = "jam-pc";
const APP_INDEX: &str = include_str!("../../../extension/jam-pc/index.js");
const APP_MANIFEST: &str = include_str!("../../../extension/jam-pc/manifest.json");

// ---------------- caminhos ----------------
fn server_file() -> PathBuf {
    env_dir("APPDATA").join("JamParaPC").join("server.txt")
}
fn env_dir(k: &str) -> PathBuf {
    PathBuf::from(env::var(k).unwrap_or_default())
}
fn spotify_exe() -> PathBuf {
    env_dir("APPDATA").join("Spotify").join("Spotify.exe")
}
fn spotify_prefs() -> PathBuf {
    env_dir("APPDATA").join("Spotify").join("prefs")
}
fn spicetify_dir() -> PathBuf {
    env_dir("LOCALAPPDATA").join("spicetify")
}
fn spicetify_exe() -> PathBuf {
    spicetify_dir().join("spicetify.exe")
}
fn spicetify_cfg_dir() -> PathBuf {
    env_dir("APPDATA").join("spicetify")
}
fn config_path() -> PathBuf {
    spicetify_cfg_dir().join("config-xpui.ini")
}
fn ext_path() -> PathBuf {
    spicetify_cfg_dir().join("Extensions").join("jam.js")
}
fn app_dir() -> PathBuf {
    spicetify_cfg_dir().join("CustomApps").join(APP_NAME)
}

fn store_spotify_installed() -> bool {
    fs::read_dir(env_dir("LOCALAPPDATA").join("Packages"))
        .map(|rd| {
            rd.flatten()
                .any(|e| e.file_name().to_string_lossy().starts_with("SpotifyAB.SpotifyMusic"))
        })
        .unwrap_or(false)
}

/// O campo `key` do config-xpui.ini (lista separada por |) contém `item`?
fn config_has(key: &str, item: &str) -> bool {
    fs::read_to_string(config_path())
        .map(|c| {
            c.lines().any(|l| {
                l.split_once('=')
                    .map(|(k, v)| k.trim() == key && v.split('|').any(|x| x.trim() == item))
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false)
}
fn jam_enabled() -> bool {
    config_has("extensions", "jam.js") && config_has("custom_apps", APP_NAME)
}

fn backup_exists() -> bool {
    fs::read_dir(spicetify_cfg_dir().join("Backup"))
        .map(|mut d| d.next().is_some())
        .unwrap_or(false)
}

// ---------------- Spicetify ----------------
fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for c2 in chars.by_ref() {
                    if c2.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

/// Roda o spicetify sem abrir janela. A saída vai para um arquivo temporário (não para um pipe),
/// porque o `apply` reinicia o Spotify e um pipe herdado poderia deixar a espera presa.
fn run_spicetify(args: &[&str]) -> Result<String, String> {
    let log = env::temp_dir().join(format!("jam-spicetify-{}.log", std::process::id()));
    let file = fs::File::create(&log).map_err(|e| e.to_string())?;
    let mut cmd = Command::new(spicetify_exe());
    cmd.arg("--bypass-admin")
        .args(args)
        .stdin(Stdio::null())
        .stdout(file.try_clone().map_err(|e| e.to_string())?)
        .stderr(file);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let status = cmd
        .status()
        .map_err(|e| format!("Não consegui rodar o Spicetify: {e}"))?;
    let text = strip_ansi(&fs::read_to_string(&log).unwrap_or_default());
    let _ = fs::remove_file(&log);
    let has_error = text
        .lines()
        .any(|l| l.trim_start().to_lowercase().starts_with("error"));
    if status.success() && !has_error {
        Ok(text)
    } else {
        let msg = text.trim();
        Err(if msg.is_empty() {
            format!("Spicetify terminou com erro ({status})")
        } else {
            msg.to_string()
        })
    }
}

fn spicetify_version() -> Option<String> {
    if !spicetify_exe().exists() {
        return None;
    }
    run_spicetify(&["--version"])
        .ok()
        .map(|v| v.trim().lines().next().unwrap_or("").to_string())
        .filter(|v| !v.is_empty())
}

fn http() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .user_agent(concat!("jam-instalador/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|e| e.to_string())
}

/// Versão mais nova pelo redirecionamento de /releases/latest (não usa a API do GitHub,
/// que tem limite de consultas por IP).
fn latest_spicetify_version() -> String {
    let client = reqwest::blocking::Client::builder()
        .user_agent(concat!("jam-instalador/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .build();
    let tag = client.ok().and_then(|c| {
        c.head("https://github.com/spicetify/cli/releases/latest")
            .send()
            .ok()
            .and_then(|r| {
                r.headers()
                    .get("location")
                    .and_then(|l| l.to_str().ok())
                    .map(|l| l.rsplit('/').next().unwrap_or("").trim_start_matches('v').to_string())
            })
    });
    match tag {
        Some(t) if !t.is_empty() && t.chars().all(|c| c.is_ascii_digit() || c == '.') => t,
        _ => SPICETIFY_FALLBACK.to_string(),
    }
}

fn install_spicetify() -> Result<String, String> {
    let ver = latest_spicetify_version();
    let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
    let url = format!(
        "https://github.com/spicetify/cli/releases/download/v{ver}/spicetify-{ver}-windows-{arch}.zip"
    );
    let bytes = http()?
        .get(&url)
        .send()
        .and_then(|r| r.error_for_status())
        .and_then(|r| r.bytes())
        .map_err(|e| format!("Falha ao baixar o Spicetify: {e}"))?;
    fs::create_dir_all(spicetify_dir()).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(io::Cursor::new(bytes)).map_err(|e| e.to_string())?;
    zip.extract(spicetify_dir())
        .map_err(|e| format!("Falha ao extrair o Spicetify: {e}"))?;
    add_to_user_path(&spicetify_dir());
    Ok(ver)
}

/// Põe a pasta do Spicetify no PATH do usuário (como o instalador oficial), preservando o tipo do valor.
#[cfg(windows)]
fn add_to_user_path(dir: &Path) {
    use winreg::{enums::*, types::FromRegValue, RegKey, RegValue};
    let Ok(envk) = RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags("Environment", KEY_READ | KEY_WRITE)
    else {
        return;
    };
    let (cur, vtype) = match envk.get_raw_value("Path") {
        Ok(raw) => (String::from_reg_value(&raw).unwrap_or_default(), raw.vtype),
        Err(_) => (String::new(), REG_EXPAND_SZ),
    };
    let d = dir.to_string_lossy().to_string();
    if cur
        .split(';')
        .any(|p| p.trim().trim_end_matches('\\').eq_ignore_ascii_case(&d))
    {
        return;
    }
    let new = if cur.trim().is_empty() {
        d
    } else {
        format!("{};{}", cur.trim_end_matches(';'), d)
    };
    let bytes: Vec<u8> = new
        .encode_utf16()
        .chain(std::iter::once(0))
        .flat_map(|u| u.to_le_bytes())
        .collect();
    let _ = envk.set_raw_value("Path", &RegValue { bytes, vtype });
}
#[cfg(not(windows))]
fn add_to_user_path(_: &Path) {}

// ---------------- versões ----------------
/// Lê `const JAM_VERSION = 'x.y.z'` de um jam.js.
fn jam_version_in(src: &str) -> Option<String> {
    let i = src.find("JAM_VERSION")?;
    let rest = &src[i..];
    let a = rest.find('\'')? + 1;
    let b = rest[a..].find('\'')? + a;
    let v = &rest[a..b];
    (!v.is_empty() && v.chars().all(|c| c.is_ascii_digit() || c == '.')).then(|| v.to_string())
}
fn parse_ver(v: &str) -> (u32, u32, u32) {
    let mut it = v.split('.').map(|x| x.parse().unwrap_or(0));
    (it.next().unwrap_or(0), it.next().unwrap_or(0), it.next().unwrap_or(0))
}
fn newer(a: &str, b: &str) -> bool {
    parse_ver(a) > parse_ver(b)
}
fn installed_jam_version() -> Option<String> {
    fs::read_to_string(ext_path()).ok().and_then(|s| jam_version_in(&s))
}

#[derive(serde::Deserialize, Default)]
struct ServerVersions {
    extension: Option<String>,
    installer: Option<String>,
}
fn server_versions() -> ServerVersions {
    let Some(base) = server() else { return ServerVersions::default() };
    reqwest::blocking::Client::builder()
        .user_agent(concat!("jam-instalador/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(6))
        .build()
        .ok()
        .and_then(|c| c.get(format!("{base}/version")).send().ok())
        .and_then(|r| r.text().ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn install_jam_file() -> Result<String, String> {
    let base = server().ok_or("Configure o servidor da Jam primeiro.")?;
    let dir = ext_path().parent().unwrap().to_path_buf();
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let remote = http().ok().and_then(|c| {
        c.get(format!("{base}/jam.js"))
            .send()
            .and_then(|r| r.error_for_status())
            .and_then(|r| r.text())
            .ok()
    });
    let embedded_v = jam_version_in(EMBEDDED_JAM).unwrap_or_default();
    // Usa a do servidor, a não ser que ela falte ou seja mais velha que a embutida no .exe.
    let (src, origem) = match remote {
        Some(t)
            if t.contains("JamForDesktop")
                && !newer(&embedded_v, &jam_version_in(&t).unwrap_or_default()) =>
        {
            (t, "do servidor")
        }
        _ => (EMBEDDED_JAM.to_string(), "embutida no instalador"),
    };
    let ver = jam_version_in(&src).map(|v| format!("v{v} ")).unwrap_or_default();
    let src = with_server(&src, &ws_url(&base));
    fs::write(ext_path(), &src).map_err(|e| format!("Não consegui salvar a extensão: {e}"))?;
    fs::create_dir_all(app_dir()).map_err(|e| e.to_string())?;
    fs::write(app_dir().join("index.js"), APP_INDEX).map_err(|e| e.to_string())?;
    fs::write(app_dir().join("manifest.json"), APP_MANIFEST).map_err(|e| e.to_string())?;
    Ok(format!("{ver}salva ({origem})"))
}

fn enable_jam() -> Result<(), String> {
    if !config_path().exists() {
        // Qualquer comando de config cria o config-xpui.ini padrão na primeira vez.
        let _ = run_spicetify(&["-q", "config"]);
    }
    if !config_has("extensions", "jam.js") {
        run_spicetify(&["-q", "config", "extensions", "jam.js"])?;
    }
    if !config_has("custom_apps", APP_NAME) {
        run_spicetify(&["-q", "config", "custom_apps", APP_NAME])?;
    }
    if jam_enabled() {
        Ok(())
    } else {
        Err("Não consegui ativar a extensão no config do Spicetify.".into())
    }
}

fn apply(repair: bool) -> Result<(), String> {
    if repair && backup_exists() {
        return run_spicetify(&["-q", "restore", "backup", "apply"]).map(|_| ());
    }
    let first = if backup_exists() {
        run_spicetify(&["-q", "apply"])
    } else {
        run_spicetify(&["-q", "backup", "apply"])
    };
    match first {
        Ok(_) => Ok(()),
        // Comum depois que o Spotify atualiza: o backup antigo não serve mais.
        Err(e1) => run_spicetify(&["-q", "restore", "backup", "apply"])
            .map(|_| ())
            .map_err(|e2| format!("{e1}\n\nNa segunda tentativa:\n{e2}")),
    }
}

// ---------------- Spotify ----------------
fn no_window(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd
}

fn powershell(script: &str) -> Result<String, String> {
    let out = no_window(Command::new("powershell").args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script]))
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Não consegui rodar o PowerShell: {e}"))?;
    let text = String::from_utf8_lossy(&out.stdout).to_string() + &String::from_utf8_lossy(&out.stderr);
    if out.status.success() {
        Ok(text)
    } else {
        Err(text.trim().to_string())
    }
}

fn ps_quote(p: &Path) -> String {
    format!("'{}'", p.to_string_lossy().replace('\'', "''"))
}

fn wait_for(secs: u64, cond: impl Fn() -> bool) -> bool {
    for _ in 0..secs {
        if cond() {
            return true;
        }
        std::thread::sleep(Duration::from_secs(1));
    }
    cond()
}

/// Tira o Spotify da Microsoft Store (só do usuário atual; não precisa de administrador).
fn remove_store_spotify() -> Result<(), String> {
    powershell("Get-AppxPackage SpotifyAB.SpotifyMusic | Remove-AppxPackage -ErrorAction Stop")
        .map_err(|e| format!("Não consegui remover o Spotify da Microsoft Store: {e}"))?;
    if wait_for(30, || !store_spotify_installed()) {
        Ok(())
    } else {
        Err("O Spotify da Microsoft Store continua instalado. Desinstale pelo Windows e tente de novo.".into())
    }
}

/// Baixa o SpotifySetup.exe oficial, confere a assinatura e instala (a janela do Spotify mostra o progresso).
fn install_spotify() -> Result<(), String> {
    let dir = env::temp_dir().join(format!("jam-spotify-setup-{}", std::process::id()));
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let file = dir.join("SpotifySetup.exe");
    let bytes = http()?
        .get(SPOTIFY_SETUP)
        .send()
        .and_then(|r| r.error_for_status())
        .and_then(|r| r.bytes())
        .map_err(|e| format!("Falha ao baixar o Spotify: {e}"))?;
    fs::write(&file, &bytes).map_err(|e| e.to_string())?;
    let q = ps_quote(&file);
    let sig = powershell(&format!(
        "$s = Get-AuthenticodeSignature -LiteralPath {q}; if ($s.Status -eq 'Valid' -and $s.SignerCertificate.Subject -match 'O=Spotify AB') {{ 'ASSINATURA-OK' }}"
    ))
    .unwrap_or_default();
    if !sig.contains("ASSINATURA-OK") {
        let _ = fs::remove_dir_all(&dir);
        return Err("O instalador baixado não tem a assinatura da Spotify. Por segurança, não vou rodar.".into());
    }
    let run = Command::new(&file).status();
    let ok = wait_for(300, || spotify_exe().exists());
    let _ = fs::remove_dir_all(&dir);
    run.map_err(|e| format!("Não consegui abrir o instalador do Spotify: {e}"))?;
    if ok {
        Ok(())
    } else {
        Err("A instalação do Spotify não terminou. Tente de novo.".into())
    }
}

// ---------------- comandos chamados pela tela ----------------
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    spotify: &'static str, // "site" | "store" | "none"
    spotify_ready: bool,   // já foi aberto e logado (existe o arquivo prefs)
    spicetify: Option<String>,
    jam_file: bool,
    jam_enabled: bool,
    jam_version: Option<String>,    // instalada neste PC
    latest_version: Option<String>, // publicada no servidor
    installer_version: &'static str,
    latest_installer: Option<String>,
}

#[tauri::command]
async fn status() -> Status {
    tauri::async_runtime::spawn_blocking(|| Status {
        spotify: if spotify_exe().exists() {
            "site"
        } else if store_spotify_installed() {
            "store"
        } else {
            "none"
        },
        spotify_ready: spotify_prefs().exists(),
        spicetify: spicetify_version(),
        jam_file: ext_path().exists() && app_dir().join("index.js").exists(),
        jam_enabled: jam_enabled(),
        jam_version: installed_jam_version(),
        latest_version: None,
        installer_version: env!("CARGO_PKG_VERSION"),
        latest_installer: None,
    })
    .await
    .map(|mut s| {
        let v = server_versions();
        s.latest_version = v.extension.or_else(|| jam_version_in(EMBEDDED_JAM));
        s.latest_installer = v.installer;
        s
    })
    .unwrap_or(Status {
        spotify: "none",
        spotify_ready: false,
        spicetify: None,
        jam_file: false,
        jam_enabled: false,
        jam_version: None,
        latest_version: None,
        installer_version: env!("CARGO_PKG_VERSION"),
        latest_installer: None,
    })
}

#[derive(Serialize, Clone)]
struct Progress {
    step: &'static str,
    state: &'static str, // "run" | "ok" | "err"
    msg: String,
}

fn emit(app: &AppHandle, step: &'static str, state: &'static str, msg: impl Into<String>) {
    let _ = app.emit("progress", Progress { step, state, msg: msg.into() });
}

fn run_install(app: &AppHandle, repair: bool, swap_store: bool) -> Result<String, String> {
    macro_rules! step {
        ($id:expr, $run:expr, $body:expr) => {{
            emit(app, $id, "run", $run);
            match $body {
                Ok(m) => emit(app, $id, "ok", m),
                Err(e) => {
                    let e: String = e;
                    emit(app, $id, "err", e.clone());
                    return Err(e);
                }
            }
        }};
    }

    step!("spotify", "Procurando o Spotify…", (|| -> Result<String, String> {
        let mut installed_now = false;
        if !spotify_exe().exists() {
            if store_spotify_installed() {
                if !swap_store {
                    return Err("STORE".into());
                }
                emit(app, "spotify", "run", "Removendo o Spotify da Microsoft Store…");
                remove_store_spotify()?;
            }
            emit(app, "spotify", "run", "Baixando e instalando o Spotify mais novo… acompanhe a janela do Spotify");
            install_spotify()?;
            installed_now = true;
        }
        if !spotify_prefs().exists() {
            let _ = Command::new(spotify_exe()).spawn();
            emit(app, "spotify", "run", "Entre na sua conta no Spotify que abriu. Eu continuo sozinho depois do login…");
            if !wait_for(15 * 60, || spotify_prefs().exists()) {
                return Err("Não vi o login no Spotify. Entre na sua conta e clique em Instalar de novo.".into());
            }
            std::thread::sleep(Duration::from_secs(3));
        }
        Ok(if installed_now { "Spotify instalado (versão mais nova)".into() } else { "Spotify do site encontrado".into() })
    })());

    step!("spicetify", "Instalando o Spicetify…", {
        match spicetify_version() {
            Some(v) => Ok(format!("Spicetify {v} já instalado")),
            None => install_spicetify().map(|v| format!("Spicetify {v} instalado")),
        }
    });

    step!("jam", "Baixando a extensão Jam…", install_jam_file().map(|o| format!("Extensão {o}")));

    step!("config", "Ativando a extensão…", enable_jam().map(|_| "Extensão ativada".to_string()));

    step!(
        "apply",
        if repair { "Reparando o Spotify…" } else { "Aplicando no Spotify (ele vai reiniciar)…" },
        apply(repair).map(|_| "Aplicado. O Spotify reiniciou com a Jam.".to_string())
    );

    Ok("ok".into())
}

#[tauri::command]
async fn install(app: AppHandle, repair: bool, swap_store: Option<bool>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || run_install(&app, repair, swap_store.unwrap_or(false)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn remove() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| {
        if config_has("extensions", "jam.js") {
            run_spicetify(&["-q", "config", "extensions", "jam.js-"])?;
        }
        if config_has("custom_apps", APP_NAME) {
            let off = format!("{APP_NAME}-");
            run_spicetify(&["-q", "config", "custom_apps", off.as_str()])?;
        }
        let _ = fs::remove_file(ext_path());
        let _ = fs::remove_dir_all(app_dir());
        run_spicetify(&["-q", "apply"]).map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------- relógio do PC ----------------
// A sincronia da Jam usa o relógio do servidor e não depende da hora do PC. Mas com a hora muito
// errada (horas ou dias) os certificados HTTPS parecem vencidos: o Spotify não faz login e a Jam não
// conecta. Aqui só avisamos e, se a pessoa clicar, acertamos (com permissão de administrador).

/// "Mon, 07 Dec 2026 01:11:33 GMT" -> segundos desde 1970 (UTC).
fn parse_http_date(s: &str) -> Option<i64> {
    let p: Vec<&str> = s.split_whitespace().collect();
    if p.len() < 5 {
        return None;
    }
    let day: i64 = p[1].parse().ok()?;
    let month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
        .iter()
        .position(|m| *m == p[2])? as i64
        + 1;
    let year: i64 = p[3].parse().ok()?;
    let hms: Vec<i64> = p[4].split(':').map(|x| x.parse().ok()).collect::<Option<_>>()?;
    if hms.len() != 3 || !(1..=31).contains(&day) {
        return None;
    }
    // dias desde 1970-01-01 (algoritmo days_from_civil)
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hms[0] * 3600 + hms[1] * 60 + hms[2])
}

fn now_secs() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

/// Quanto o relógio do PC está atrasado (+) ou adiantado (−) em segundos, pela hora do servidor.
fn clock_offset() -> Option<f64> {
    let c = reqwest::blocking::Client::builder()
        .user_agent(concat!("jam-instalador/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(6))
        .build()
        .ok()?;
    // por http:// (sem TLS): com o relógio do PC muito errado o HTTPS falha, justamente o caso que
    // precisamos detectar. Só lê o cabeçalho Date.
    let url = format!("{}/version", server()?.replacen("https://", "http://", 1));
    let t0 = now_secs();
    let r = c.head(url).send().ok()?;
    let t1 = now_secs();
    let server = parse_http_date(r.headers().get("date")?.to_str().ok()?)? as f64 + 0.5; // Date corta os décimos
    Some(server - (t0 + t1) / 2.0)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Clock {
    offset_secs: Option<f64>, // None: não deu para medir (sem internet)
    wrong: bool,
}
fn clock_status() -> Clock {
    let offset_secs = clock_offset();
    Clock { offset_secs, wrong: offset_secs.is_some_and(|o| o.abs() > CLOCK_WARN_SECS) }
}

#[tauri::command]
async fn clock() -> Clock {
    tauri::async_runtime::spawn_blocking(clock_status)
        .await
        .unwrap_or(Clock { offset_secs: None, wrong: false })
}

/// Acerta a hora do Windows: ajusta pela diferença medida agora (vale mesmo com dias de erro, que o
/// w32tm recusa) e liga a sincronização automática do Windows para não voltar a errar.
/// Pede permissão de administrador (UAC) só aqui, quando a pessoa clica.
#[tauri::command]
async fn fix_clock() -> Result<Clock, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let off = clock_offset().ok_or("Não consegui ver a hora certa: confira a internet e tente de novo.")?;
        let secs = off.round() as i64;
        // sem aspas no script elevado: só números e comandos fixos
        let inner = format!(
            "Set-Date -Adjust ([TimeSpan]::FromSeconds({secs})) | Out-Null;              Set-Service w32time -StartupType Automatic; Start-Service w32time; w32tm /resync /force | Out-Null"
        );
        let outer = format!(
            "Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-Command','{inner}'"
        );
        powershell(&outer).map_err(|e| {
            if e.to_lowercase().contains("cancel") {
                "Sem a permissão de administrador não dá para mudar a hora.".to_string()
            } else {
                format!("Não consegui acertar a hora: {e}")
            }
        })?;
        Ok(clock_status())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------- servidor da Jam ----------------
/// Servidor escolhido nesta máquina; senão, o embutido na compilação.
fn server() -> Option<String> {
    fs::read_to_string(server_file())
        .ok()
        .and_then(|s| normalize_server(&s))
        .or_else(|| BUILT_IN_SERVER.and_then(normalize_server))
}

/// "jam.exemplo.com", "https://jam.exemplo.com/", "wss://jam.exemplo.com" -> "https://jam.exemplo.com".
/// Sem esquema vira https; http só para testar na rede local.
fn normalize_server(input: &str) -> Option<String> {
    let s = input.trim().trim_end_matches('/');
    let (scheme, rest) = match s.split_once("://") {
        Some((sc, r)) => (sc.to_ascii_lowercase(), r),
        None => ("https".to_string(), s),
    };
    let scheme = match scheme.as_str() {
        "https" | "wss" => "https",
        "http" | "ws" => "http",
        _ => return None,
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    let ok = !host.is_empty()
        && host.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']'));
    ok.then(|| format!("{scheme}://{}", host.to_ascii_lowercase()))
}

/// Endereço que a extensão usa (WebSocket).
fn ws_url(base: &str) -> String {
    base.replacen("https://", "wss://", 1).replacen("http://", "ws://", 1)
}

/// Grava o servidor escolhido como padrão dentro do jam.js instalado.
fn with_server(src: &str, ws: &str) -> String {
    for marker in ["const DEFAULT_SERVER = '", "LS.get(KEY('server')) || '"] {
        if let Some(i) = src.find(marker) {
            let start = i + marker.len();
            if let Some(len) = src[start..].find('\'') {
                return format!("{}{}{}", &src[..start], ws, &src[start + len..]);
            }
        }
    }
    src.to_string()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerInfo {
    server: Option<String>,
    built_in: Option<String>,
}

#[tauri::command]
fn get_server() -> ServerInfo {
    ServerInfo { server: server(), built_in: BUILT_IN_SERVER.and_then(normalize_server) }
}

/// Confere se o endereço é mesmo um servidor da Jam (GET /version) e guarda.
#[tauri::command]
async fn set_server(input: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = normalize_server(&input).ok_or("Endereço inválido. Exemplo: jam.seudominio.com")?;
        let c = reqwest::blocking::Client::builder()
            .user_agent(concat!("jam-instalador/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(8))
            .build()
            .map_err(|e| e.to_string())?;
        let r = c
            .get(format!("{base}/version"))
            .send()
            .map_err(|_| format!("Não consegui falar com {base}. Confira o endereço e a internet."))?;
        let v: serde_json::Value = r.text().ok().and_then(|t| serde_json::from_str(&t).ok()).ok_or_else(|| format!("{base} respondeu, mas não parece um servidor da Jam."))?;
        if v.get("extension").is_none() {
            return Err(format!("{base} respondeu, mas não parece um servidor da Jam."));
        }
        let f = server_file();
        fs::create_dir_all(f.parent().unwrap()).map_err(|e| e.to_string())?;
        fs::write(&f, &base).map_err(|e| format!("Não consegui salvar: {e}"))?;
        Ok(base)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Aceita o link (https://.../j/CODIGO) ou só o código, e abre o Spotify na Jam.
fn parse_code(input: &str) -> Option<String> {
    let s = input.trim().trim_end_matches('/');
    let last = s.rsplit(['/', ':', '-']).next().unwrap_or(s);
    let code: String = last.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    (4..=12).contains(&code.len()).then(|| code.to_ascii_uppercase())
}

fn open_external(target: &str) -> Result<(), String> {
    Command::new("explorer")
        .arg(target)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn join(input: String) -> Result<String, String> {
    let code = parse_code(&input).ok_or("Cole o link do convite ou o código de 6 letras.")?;
    open_external(&format!("spotify:search:jam-{code}"))?;
    Ok(code)
}

#[tauri::command]
fn open_link(which: String) -> Result<(), String> {
    let base = server();
    let download = base.as_ref().map(|b| format!("{b}/download"));
    let url = match which.as_str() {
        "spotify" => Some(SPOTIFY_DOWNLOAD),
        "store" => Some("ms-settings:appsfeatures"),
        "dateandtime" => Some("ms-settings:dateandtime"),
        "download" => download.as_deref(),
        _ => base.as_deref(),
    };
    open_external(url.ok_or("Configure o servidor da Jam primeiro.")?)
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![status, install, remove, join, open_link, clock, fix_clock, get_server, set_server])
        .run(tauri::generate_context!())
        .expect("erro ao iniciar o instalador");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codigo_do_link_ou_digitado() {
        assert_eq!(parse_code("https://jam.exemplo.com/j/qp2pb7").as_deref(), Some("QP2PB7"));
        assert_eq!(parse_code("https://jam.exemplo.com/j/QP2PB7/").as_deref(), Some("QP2PB7"));
        assert_eq!(parse_code("  k7q2mz ").as_deref(), Some("K7Q2MZ"));
        assert_eq!(parse_code("spotify:search:jam-ABC123").as_deref(), Some("ABC123"));
        assert_eq!(parse_code("oi"), None);
    }

    #[test]
    fn versoes() {
        assert_eq!(jam_version_in("  const JAM_VERSION = '1.2.3';").as_deref(), Some("1.2.3"));
        assert_eq!(jam_version_in("sem versão"), None);
        assert!(jam_version_in(EMBEDDED_JAM).is_some(), "jam.js precisa de const JAM_VERSION");
        assert!(newer("1.10.0", "1.9.9"));
        assert!(!newer("1.1.0", "1.1.0"));
        assert!(newer("2.0", "1.9.9"));
    }

    #[test]
    fn endereco_do_servidor() {
        assert_eq!(normalize_server("jam.exemplo.com").as_deref(), Some("https://jam.exemplo.com"));
        assert_eq!(normalize_server(" https://Jam.Exemplo.com/ ").as_deref(), Some("https://jam.exemplo.com"));
        assert_eq!(normalize_server("wss://jam.exemplo.com/j/ABC").as_deref(), Some("https://jam.exemplo.com"));
        assert_eq!(normalize_server("http://192.168.0.10:8787").as_deref(), Some("http://192.168.0.10:8787"));
        assert_eq!(normalize_server("ftp://x.com"), None);
        assert_eq!(normalize_server(""), None);
        assert_eq!(normalize_server("a b.com"), None);
        assert_eq!(ws_url("https://jam.exemplo.com"), "wss://jam.exemplo.com");
        assert_eq!(ws_url("http://127.0.0.1:8787"), "ws://127.0.0.1:8787");
    }

    #[test]
    fn grava_servidor_no_jam_js() {
        let novo = "const DEFAULT_SERVER = 'wss://velho.com'; // x";
        assert_eq!(with_server(novo, "wss://meu.com"), "const DEFAULT_SERVER = 'wss://meu.com'; // x");
        let antigo = "return LS.get(KEY('server')) || 'wss://velho.com';";
        assert_eq!(with_server(antigo, "wss://meu.com"), "return LS.get(KEY('server')) || 'wss://meu.com';");
        assert!(with_server(EMBEDDED_JAM, "wss://meu.com").contains("const DEFAULT_SERVER = 'wss://meu.com'"));
    }

    #[test]
    fn data_do_cabecalho_http() {
        assert_eq!(parse_http_date("Thu, 01 Jan 1970 00:00:00 GMT"), Some(0));
        assert_eq!(parse_http_date("Mon, 07 Dec 2026 01:11:33 GMT"), Some(1_796_605_893));
        assert_eq!(parse_http_date("Tue, 29 Feb 2028 12:00:00 GMT"), Some(1_835_438_400));
        assert_eq!(parse_http_date("lixo"), None);
    }

    #[test]
    #[ignore] // usa a internet: cargo test -- --ignored
    fn mede_relogio_no_servidor() {
        let c = clock_status();
        println!("diferença do relógio: {:?} s", c.offset_secs);
        assert!(c.offset_secs.is_some());
    }

    #[test]
    fn tira_cores_do_terminal() {
        assert_eq!(strip_ansi("\u{1b}[31merror\u{1b}[0m algo"), "error algo");
    }
}
