/**
 * Sidecar 数据目录与环境变量初始化。
 *
 * 必须在 import 上游 `vendor/dsh-we/lib/**` 之前执行，确保 `DSH_WE_DATA_DIR` 与
 * `DSH_WE_SKIP_HOST_CHECK` 在上游模块顶层求值前就绪。
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';

/**
 * 解析并确保 Antigravity Wallpaper Engine Sidecar 的持久化数据目录存在。
 * 优先级：
 *   1. AG_WE_DATA_DIR
 *   2. ANTIGRAVITY_EXECUTABLE_DATA_DIR（Antigravity Sidecar 运行时标准环境变量）
 *   3. DSH_WE_DATA_DIR
 *   4. ~/.gemini/antigravity/sidecar_data/wallpaper-engine/daemon/data
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function initDataDirEnv(env = process.env) {
  const custom = (env.AG_WE_DATA_DIR || '').trim();
  const agExecDir = (env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '').trim();
  const dshDir = (env.DSH_WE_DATA_DIR || '').trim();

  const resolved = custom
    ? resolve(custom)
    : agExecDir
      ? resolve(join(agExecDir, 'dsh-we-data'))
      : dshDir
        ? resolve(dshDir)
        : resolve(join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'wallpaper-engine', 'daemon', 'data'));

  mkdirSync(resolved, { recursive: true });
  env.DSH_WE_DATA_DIR = resolved;
  env.DSH_WE_SKIP_HOST_CHECK = '1';
  return resolved;
}

export const DATA_DIR = initDataDirEnv();
export const AG_CONFIG_PATH = join(DATA_DIR, 'ag-config.json');
