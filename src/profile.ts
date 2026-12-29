import { promises as fs, constants } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { samePathOnDisk } from './util.js';

export const mainHome = homedir();
export type Profile = 'isolated' | 'main';
const configured = process.env.AGY_BRIDGE_PROFILE ?? 'isolated';
if (configured !== 'isolated' && configured !== 'main') throw new Error('AGY_BRIDGE_PROFILE must be isolated or main.');
export const defaultProfile: Profile = configured;
export const isolated = defaultProfile === 'isolated';
const override = process.env.AGY_BRIDGE_HOME;
if (override && !path.isAbsolute(override)) throw new Error('AGY_BRIDGE_HOME requires an absolute path.');
export function profilePaths(profile: Profile) {
  const home = profile === 'isolated' ? path.resolve(override || path.join(mainHome, '.agy-reviews')) : mainHome;
  return { home, state: path.join(home, '.codex-antigravity-mcp') };
}
export const { home, state } = profilePaths(defaultProfile);

export async function prepareProfile(profile: Profile = defaultProfile) {
  if (profile === 'main') return;
  const { home } = profilePaths(profile);
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  if (await samePathOnDisk(home, mainHome) || await samePathOnDisk(path.join(home, '.gemini'), path.join(mainHome, '.gemini')) ||
      await samePathOnDisk(path.join(home, '.gemini', 'antigravity-cli'), path.join(mainHome, '.gemini', 'antigravity-cli'))) {
    throw new Error('Isolated profile resolves to the main profile. Choose a different AGY_BRIDGE_HOME.');
  }
}

export function profileEnv(profile: Profile = defaultProfile): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (/^AGY_BRIDGE_PROFILE$/i.test(key)) delete env[key];
  env.AGY_BRIDGE_PROFILE = profile;
  if (profile === 'isolated') {
    const { home } = profilePaths(profile);
    // Remove case variants too. Windows may pass only the first spelling to a child.
    for (const key of Object.keys(env)) {
      if (/^(HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|HOMESHARE|APPDATA|LOCALAPPDATA|XDG_(CONFIG|DATA|CACHE|STATE)_HOME|GEMINI_CLI_HOME|GEMINI_HOME|ANTIGRAVITY_HOME|AGY_HOME)$/i.test(key)) delete env[key];
    }
    Object.assign(env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home,'.config'),
      XDG_DATA_HOME: path.join(home,'.local','share'), XDG_CACHE_HOME: path.join(home,'.cache'), XDG_STATE_HOME: path.join(home,'.local','state') });
    if (process.platform === 'win32') {
      if (/^[A-Za-z]:/.test(home)) Object.assign(env, { HOMEDRIVE: home.slice(0,2), HOMEPATH: home.slice(2) });
      Object.assign(env, { LOCALAPPDATA: path.join(home,'AppData','Local'), APPDATA: path.join(home,'AppData','Roaming') });
    }
  }
  return env;
}

export async function executable() {
  const custom = process.env.AGY_BRIDGE_PATH;
  if (custom && !path.isAbsolute(custom)) throw new Error('AGY_BRIDGE_PATH must be absolute.');
  const win = process.platform === 'win32';
  const dirs = (process.env.PATH ?? '').split(path.delimiter).map(d => d.replace(/^"|"$/g,'')).filter(d => path.isAbsolute(d));
  dirs.push(win ? path.join(process.env.LOCALAPPDATA || path.join(mainHome,'AppData','Local'),'agy','bin') : path.join(mainHome,'.local','bin'));
  for (const file of custom ? [custom] : dirs.map(d => path.join(d,win ? 'agy.exe' : 'agy'))) {
    try {
      await fs.access(file, /\.mjs$/i.test(file) ? constants.R_OK : constants.X_OK);
      if ((await fs.stat(file)).isFile()) return file;
    } catch { /* try next path */ }
  }
  throw new Error('Cannot find agy. Set AGY_BRIDGE_PATH to the installed Antigravity CLI executable.');
}

export function command(file: string, args: string[]): [string, string[]] {
  return /\.mjs$/i.test(file) ? [process.execPath, [file, ...args]] : [file, args];
}
