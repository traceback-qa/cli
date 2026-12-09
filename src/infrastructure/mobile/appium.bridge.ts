/**
 * Appium Bridge — relays commands between the backend agent and a mobile device.
 *
 * The backend's mobile agent can't talk to devices directly. Instead:
 *   1. The CLI connects to the backend via Socket.IO
 *   2. The backend agent sends commands (tap, type, swipe, screenshot)
 *   3. This bridge receives those commands and executes them via Appium
 *   4. Results (screenshots, UI trees, action outcomes) are sent back
 *
 * The bridge attaches to whatever app is currently open on the device —
 * it doesn't launch or install anything. The user opens their app first,
 * then the agent tests it.
 *
 * Requires: Appium server running (`appium` command) and a device/emulator.
 */

import { io, type Socket } from 'socket.io-client';
import http from 'http';
import { spawn, type ChildProcess, execSync } from 'child_process';
import fs from 'fs/promises';
import { wdaDerivedDataPath, wdaIsPrebuilt } from './wda-prebuild.js';
import { ensureAppiumServer } from './appium.server.js';
import { enrichMobileEnv } from './sdk.detector.js';

export interface AppiumBridgeOptions {
  /** Backend API base URL (e.g. http://localhost:8000/api/v1) */
  apiBaseUrl: string;
  /** CLI auth token (tb_xxx) */
  authToken: string;
  /** Device ID from adb/xcrun (e.g. emulator-5554, ABCD-1234) */
  deviceId: string;
  /** Platform: "android" or "ios" */
  platform: 'android' | 'ios';
  /** Device name for display */
  deviceName: string;
  /** Appium server URL (default: http://localhost:4723) */
  appiumUrl?: string;
}

export interface AppiumSession {
  /** The Socket.IO session ID assigned by the backend */
  sessionId: string;
  /** Appium session ID for WebDriver commands */
  appiumSessionId: string;
  /** Disconnect and clean up */
  close: () => Promise<void>;
}

/**
 * Start an Appium session and connect the bridge to the backend.
 *
 * This:
 *   1. Creates an Appium session that attaches to the current app on the device
 *   2. Connects to the backend via Socket.IO
 *   3. Listens for agent commands and relays them to Appium
 *   4. Returns the session ID for use in run requests
 */
export async function startAppiumBridge(opts: AppiumBridgeOptions): Promise<AppiumSession> {
  enrichMobileEnv();
  const appiumUrl = opts.appiumUrl || 'http://localhost:4723';
  let recordingProcess: ChildProcess | null = null;
  const recordingPath = `/tmp/traceback_recording_${opts.deviceId}.mp4`;

  // Step 0: Ensure Appium server is running (auto-starts if needed)
  const serverHandle = await ensureAppiumServer({ appiumUrl, platform: opts.platform });

  try {
    // Step 1: Create an Appium session that attaches to the current foreground app.
    // We use autoLaunch=false so it doesn't launch a new app — just connects to whatever's open.
    const iosHasPrebuiltWda = opts.platform === 'ios' && wdaIsPrebuilt();

    const capabilities: Record<string, unknown> =
      opts.platform === 'android'
        ? {
            platformName: 'Android',
            'appium:automationName': 'UiAutomator2',
            'appium:udid': opts.deviceId,
            'appium:autoLaunch': false,
            'appium:noReset': true,
            // Attach to the current foreground app
            'appium:autoGrantPermissions': true,
          }
        : {
            platformName: 'iOS',
            'appium:automationName': 'XCUITest',
            'appium:udid': opts.deviceId,
            'appium:autoLaunch': false,
            'appium:noReset': true,
            // `traceback setup` pre-builds WDA once via a real `xcodebuild build-for-testing`
            // (see wda-prebuild.ts) specifically to avoid the first-run compile below -- these two
            // capabilities are Appium's own documented way to reuse that build: the driver runs
            // `test-without-building` against whichever simulator this session actually targets
            // instead of recompiling from scratch.
            ...(iosHasPrebuiltWda
              ? { 'appium:usePrebuiltWDA': true, 'appium:derivedDataPath': wdaDerivedDataPath() }
              : {}),
          };

    if (opts.platform === 'ios' && !iosHasPrebuiltWda) {
      // The first session against a given simulator has to compile WebDriverAgent via a real
      // `xcodebuild build-for-testing` before Appium's XCUITest driver can do anything -- there's
      // no Android equivalent (UiAutomator2 is a pre-built driver). Without this line, that
      // multi-minute one-time cost looks indistinguishable from a hang: this exact confusion led
      // to a real incident (2026-08-12) where a perfectly healthy, still-building WDA process was
      // repeatedly killed because it "looked stuck" (low CPU%, no output) when it was actually
      // working -- destroying its build cache and forcing a full cold rebuild each time. Once WDA
      // is built for a given simulator, Appium detects and reuses the still-running instance, so
      // every session after the first is fast, same as Android. `traceback setup` now offers to
      // pre-build WDA up front specifically to avoid this path -- reaching it means that either
      // wasn't run, was skipped, or failed (see its own output for which).
      // eslint-disable-next-line no-console
      console.log(
        "ℹ First run on this simulator: iOS has to build WebDriverAgent (Appium's driver " +
          'companion app) via Xcode before it can start — this can take a few minutes. Later ' +
          'runs against the same simulator reuse it and start in seconds. (Run `traceback setup` ' +
          'to pre-build it up front next time.)',
      );
    }

    const sessionRes = await fetchJson(
      `${appiumUrl}/session`,
      {
        method: 'POST',
        body: JSON.stringify({
          capabilities: { alwaysMatch: capabilities },
        }),
      },
      0,
      APPIUM_SESSION_CREATE_TIMEOUT_MS[opts.platform],
    );

    const appiumSessionId = sessionRes?.value?.sessionId;
    if (!appiumSessionId) {
      throw new Error(
        'Failed to create Appium session — is Appium running and the device connected?',
      );
    }

    // Step 2: Connect to the backend via Socket.IO
    const socketUrl = opts.apiBaseUrl.replace(/\/api\/v1$/, '');
    const socket: Socket = io(socketUrl, {
      path: '/socket.io',
      transports: ['websocket'],
      auth: { token: opts.authToken },
      query: { token: opts.authToken },
      // Keep the connection alive — mobile runs can take minutes.
      // Without these, Socket.IO drops the connection after ~25s idle.
      reconnection: true,
      reconnectionAttempts: 10,
      reconnectionDelay: 1000,
      timeout: 30_000,
    });

    // Reconnects (Socket.IO auto-reconnect after a network blip) re-fire 'connect' and re-run
    // this handshake. Tracking the session id here and sending it back as `sessionId` on every
    // `cli_auth` -- not just the first -- lets the backend rebind the SAME session onto the new
    // socket (see `mobile_bridge.register`'s `resume_session_id`) instead of minting a new one
    // that the already-running backend run loop has no way of learning about. Without this, any
    // reconnect mid-run orphaned the run permanently even though the device/Appium session itself
    // was untouched.
    let currentSessionId: string | undefined;

    socket.on('connect', () => {
      socket.emit('cli_auth', {
        token: opts.authToken,
        type: 'mobile',
        platform: opts.platform,
        deviceId: opts.deviceId,
        skipAuth: false,
        sessionId: currentSessionId,
      });
    });

    const sessionId = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        socket.disconnect();
        reject(new Error('Socket.IO connection timed out'));
      }, 15_000);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- socket.io payload shape not modeled client-side
      socket.on('cli_authenticated', (data: any) => {
        clearTimeout(timeout);
        currentSessionId = data.session_id;
        resolve(data.session_id);
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- socket.io payload shape not modeled client-side
      socket.on('cli_error', (data: any) => {
        clearTimeout(timeout);
        reject(new Error(data.message || 'CLI authentication failed'));
      });

      socket.on('connect_error', (err: Error) => {
        clearTimeout(timeout);
        reject(new Error(`Socket.IO connection failed: ${err.message}`));
      });
    });

    // Step 3: Listen for agent commands and relay them to Appium
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- socket.io payload shape not modeled client-side
    socket.on('agent_command', async (data: any) => {
      const { request_id, command, data: cmdData } = data;

      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- result shape varies per command
        let result: any = {};

        switch (command) {
          case 'capture_state': {
            // eslint-disable-next-line no-console -- direct user-facing terminal output for live progress
            console.log('[Appium] Capturing screen state...');
            // `skip_tree` (vision mode): skip the `/source` accessibility-tree dump entirely.
            // `/source` is a known-slow XCUITest operation on screens with complex native views
            // (e.g. a live react-native-maps MapView) -- it reliably timed out at 20s on exactly
            // that kind of screen in real testing. Vision mode never needs the tree (the LLM picks
            // raw pixel coordinates off the screenshot instead of numbered elements), so skipping
            // the call outright is the actual fix, not just a longer timeout on a call we don't need.
            const skipTree = cmdData?.skip_tree === true;
            const source = skipTree
              ? null
              : await fetchJson(`${appiumUrl}/session/${appiumSessionId}/source`);
            const screenshot = await fetchJson(
              `${appiumUrl}/session/${appiumSessionId}/screenshot`,
            );
            result = {
              screenshot_b64: screenshot?.value || '',
              tree: source?.value || '',
              url: '',
              title: '',
            };
            break;
          }

          case 'execute_action': {
            const { action, target, value, resolved } = cmdData;
            /* eslint-disable no-console -- direct user-facing terminal output for live action progress */
            console.log(
              `[Appium] ${action} → ${target?.what || 'no target'} (value: ${value || 'none'})`,
            );
            if (resolved?.strategy) {
              console.log(`[Appium] LLM resolved: ${resolved.strategy} = "${resolved.locator}"`);
            }
            result = await executeAppiumAction(
              appiumUrl,
              appiumSessionId,
              action,
              target,
              value,
              resolved,
              opts.platform,
            );
            if (result.error) {
              console.log(`[Appium] ✗ ${result.error}`);
            } else {
              console.log(`[Appium] ✓ ${result.result}`);
            }
            /* eslint-enable no-console */
            break;
          }

          case 'get_screen_size': {
            const size = await fetchJson(`${appiumUrl}/session/${appiumSessionId}/window/size`);
            result = {
              width: Number(size?.value?.width || 400),
              height: Number(size?.value?.height || 800),
            };
            break;
          }

          case 'goto': {
            // For mobile, "goto" means open a deep link or URL
            const url = cmdData.url || '';
            if (url.startsWith('http')) {
              await fetchJson(`${appiumUrl}/session/${appiumSessionId}/url`, {
                method: 'POST',
                body: JSON.stringify({ url }),
              });
            }
            result = { result: `Navigated to ${url}` };
            break;
          }

          case 'open_app': {
            const bundleId = cmdData.bundle_id || data.bundle_id;
            // eslint-disable-next-line no-console -- direct user-facing terminal output for live progress
            console.log(`[Appium] Opening app: ${bundleId}`);
            await fetchJson(`${appiumUrl}/session/${appiumSessionId}/appium/device/activate_app`, {
              method: 'POST',
              body: JSON.stringify({ appId: bundleId }),
            });
            result = { result: `Opened app ${bundleId}` };
            break;
          }

          case 'close_app': {
            const bundleId = cmdData.bundle_id || data.bundle_id;
            // eslint-disable-next-line no-console -- direct user-facing terminal output for live progress
            console.log(`[Appium] Closing app: ${bundleId}`);
            await fetchJson(`${appiumUrl}/session/${appiumSessionId}/appium/device/terminate_app`, {
              method: 'POST',
              body: JSON.stringify({ appId: bundleId }),
            });
            result = { result: `Closed app ${bundleId}` };
            break;
          }

          case 'open_url': {
            const url = cmdData.url || data.url;
            // eslint-disable-next-line no-console -- direct user-facing terminal output for live progress
            console.log(`[Native] Opening URL: ${url}`);
            if (opts.platform === 'ios') {
              execSync(`xcrun simctl openurl ${opts.deviceId} "${url}"`);
            } else {
              execSync(
                `adb -s ${opts.deviceId} shell am start -a android.intent.action.VIEW -d "${url}"`,
              );
            }
            result = { result: `Opened URL ${url}` };
            break;
          }

          case 'simulate_fingerprint': {
            const fingerId = cmdData.finger_id || data.finger_id || 1;
            // eslint-disable-next-line no-console -- direct user-facing terminal output for live progress
            console.log(`[Appium] Simulating fingerprint ID: ${fingerId}`);
            await fetchJson(`${appiumUrl}/session/${appiumSessionId}/appium/device/finger_print`, {
              method: 'POST',
              body: JSON.stringify({ fingerprintId: fingerId }),
            });
            result = { result: `Simulated fingerprint ${fingerId}` };
            break;
          }

          case 'get_logs': {
            // Entries since the previous call; the backend turns crashes and errors into findings.
            const type = opts.platform === 'ios' ? 'syslog' : 'logcat';
            const res = await fetchJson(`${appiumUrl}/session/${appiumSessionId}/se/log`, {
              method: 'POST',
              body: JSON.stringify({ type }),
            });
            result = { logs: Array.isArray(res?.value) ? res.value : [] };
            break;
          }

          case 'app_state': {
            const appId = cmdData.bundle_id || data.bundle_id;
            const res = await fetchJson(
              `${appiumUrl}/session/${appiumSessionId}/appium/device/app_state`,
              { method: 'POST', body: JSON.stringify({ appId, bundleId: appId }) },
            );
            result = { state: typeof res?.value === 'number' ? res.value : null };
            break;
          }

          case 'get_memory': {
            // Android only (`getPerformanceData`); XCUITest has no per-app memory reading.
            if (opts.platform !== 'android') {
              result = { kb: null };
              break;
            }
            const res = await fetchJson(
              `${appiumUrl}/session/${appiumSessionId}/appium/getPerformanceData`,
              {
                method: 'POST',
                body: JSON.stringify({
                  packageName: cmdData.bundle_id,
                  dataType: 'memoryinfo',
                  dataReadTimeout: 1,
                }),
              },
            );
            const table = res?.value;
            const col = Array.isArray(table?.[0]) ? table[0].indexOf('totalPss') : -1;
            const kb = col >= 0 ? Number(table?.[1]?.[0]?.[col]) : NaN;
            result = { kb: Number.isFinite(kb) ? kb : null };
            break;
          }

          case 'get_density': {
            if (opts.platform !== 'android') {
              result = { density: 1 };
              break;
            }
            const res = await fetchJson(
              `${appiumUrl}/session/${appiumSessionId}/appium/device/display_density`,
            );
            result = { density: Number(res?.value) / 160 || 1 };
            break;
          }

          case 'hide_keyboard': {
            if (opts.platform === 'ios') {
              await fetchJson(`${appiumUrl}/session/${appiumSessionId}/execute/sync`, {
                method: 'POST',
                body: JSON.stringify({ script: 'mobile: hideKeyboard', args: [{}] }),
              });
            } else {
              await fetchJson(`${appiumUrl}/session/${appiumSessionId}/appium/device/hide_keyboard`, {
                method: 'POST',
                body: '{}',
              });
            }
            result = { result: 'Keyboard hidden' };
            break;
          }

          case 'install_app': {
            // The backend sends a short-lived download URL for a build uploaded to the workspace.
            const url = String(cmdData.url || '');
            if (!/^https?:\/\//.test(url)) {
              result = { error: 'install_app needs an http(s) url' };
              break;
            }
            // eslint-disable-next-line no-console -- direct user-facing terminal output for live progress
            console.log('[Appium] Downloading the build to install...');
            const localPath = await downloadBuild(url, opts.platform);
            await fetchJson(
              `${appiumUrl}/session/${appiumSessionId}/appium/device/install_app`,
              { method: 'POST', body: JSON.stringify({ appPath: localPath }) },
              0,
              180_000,
            );
            result = { result: 'Installed the build' };
            break;
          }

          case 'wait_for_stable': {
            await new Promise((r) => setTimeout(r, 2000));
            result = { result: 'Waited for stable' };
            break;
          }

          case 'start_recording': {
            // eslint-disable-next-line no-console -- direct user-facing terminal output for live progress
            console.log('[Native] Starting screen recording...');
            try {
              // Delete any stale recording file
              await fs.unlink(recordingPath).catch(() => {});

              // Also start Appium driver recording as fallback
              fetchJson(`${appiumUrl}/session/${appiumSessionId}/appium/start_recording_screen`, {
                method: 'POST',
              }).catch(() => {});

              if (opts.platform === 'ios') {
                recordingProcess = spawn('xcrun', [
                  'simctl',
                  'io',
                  opts.deviceId,
                  'recordVideo',
                  '--force',
                  recordingPath,
                ]);
              } else {
                // Android: record to device sdcard first
                try {
                  execSync(
                    `adb -s ${opts.deviceId} shell "pkill -2 -f screenrecord; rm -f /sdcard/traceback_recording.mp4" || true`,
                  );
                } catch {
                  // Ignore cleanup error
                }
                recordingProcess = spawn('adb', [
                  '-s',
                  opts.deviceId,
                  'shell',
                  'screenrecord',
                  '/sdcard/traceback_recording.mp4',
                ]);
              }

              // Ignore stdout/stderr but keep process running
              recordingProcess.stdout?.on('data', () => {});
              recordingProcess.stderr?.on('data', () => {});

              result = { result: 'Started recording natively' };
            } catch (e: unknown) {
              // eslint-disable-next-line no-console -- direct user-facing terminal output for live progress
              console.error('[Native] Error starting recording:', e);
              const message = e instanceof Error ? e.message : String(e);
              result = { error: `Failed to start recording: ${message}` };
            }
            break;
          }

          case 'stop_recording': {
            // eslint-disable-next-line no-console -- direct user-facing terminal output for live progress
            console.log('[Native] Stopping screen recording...');
            if (opts.platform === 'android') {
              try {
                execSync(`adb -s ${opts.deviceId} shell pkill -2 -f screenrecord || true`);
              } catch {
                // Ignore pkill error
              }
            }

            if (recordingProcess) {
              // Send SIGINT so the recording finishes encoding properly
              recordingProcess.kill('SIGINT');

              // Wait for it to cleanly exit
              await new Promise<void>((resolve) => {
                const timeout = setTimeout(resolve, 3000);
                recordingProcess!.on('exit', () => {
                  clearTimeout(timeout);
                  resolve();
                });
              });
              recordingProcess = null;
            }

            // Brief pause to ensure MP4 moov atom is flushed to disk
            await new Promise((r) => setTimeout(r, 1000));

            try {
              if (opts.platform === 'android') {
                // Pull the file from Android sdcard
                execSync(
                  `adb -s ${opts.deviceId} pull /sdcard/traceback_recording.mp4 ${recordingPath}`,
                );
                execSync(
                  `adb -s ${opts.deviceId} shell rm -f /sdcard/traceback_recording.mp4 || true`,
                );
              }

              const videoBuffer = await fs.readFile(recordingPath);
              if (videoBuffer.length > 0) {
                result = { video_b64: videoBuffer.toString('base64') };
              } else {
                throw new Error('Empty recording file');
              }

              // Cleanup local file
              await fs.unlink(recordingPath).catch(() => {});
            } catch (e: unknown) {
              // Try fallback to Appium stop_recording_screen
              try {
                const appiumRes = await fetchJson(
                  `${appiumUrl}/session/${appiumSessionId}/appium/stop_recording_screen`,
                  { method: 'POST' },
                );
                result = { video_b64: appiumRes?.value || '' };
              } catch {
                // eslint-disable-next-line no-console -- direct user-facing terminal output for live progress
                console.error('[Native] Error retrieving recording:', e);
                result = { video_b64: '' };
              }
            }

            break;
          }

          default:
            result = { error: `Unknown command: ${command}` };
        }

        // Send the result back to the backend agent
        socket.emit('agent_response', { request_id, data: result });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- command dispatch error shape not modeled client-side
      } catch (err: any) {
        socket.emit('agent_response', {
          request_id,
          data: { error: err.message || 'Command failed' },
        });
      }
    });

    // Step 4: Return the session for use in run requests
    return {
      sessionId,
      appiumSessionId,
      close: async () => {
        socket.disconnect();
        // End the Appium session
        try {
          await fetchJson(`${appiumUrl}/session/${appiumSessionId}`, { method: 'DELETE' });
        } catch {
          // Session might already be gone
        }
        // Stop the Appium server if it was started by the CLI
        try {
          await serverHandle.stop();
        } catch {
          // Ignore errors stopping server
        }
      },
    };
  } catch (err) {
    try {
      await serverHandle.stop();
    } catch {
      // Ignore
    }
    throw err;
  }
}

/**
 * Execute a single action on the device via Appium WebDriver.
 */
/**
 * Execute an action on the device via Appium.
 *
 * If `resolved` is provided (from the LLM element resolver), it contains
 * a precise Appium locator (strategy + value). This is much more reliable
 * than trying to match element descriptions with string manipulation.
 */
type AppiumActionResult = { result: string } | { error: string };

/** Download a build to a temp file (`.apk` or `.zip`/`.app` bundle) and return its path. */
async function downloadBuild(url: string, platform: 'android' | 'ios'): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not download the build (HTTP ${res.status})`);
  const ext = platform === 'android' ? 'apk' : 'zip';
  const dest = `/tmp/traceback_build_${Date.now()}.${ext}`;
  await fs.writeFile(dest, Buffer.from(await res.arrayBuffer()));
  return dest;
}

async function executeAppiumAction(
  appiumUrl: string,
  sessionId: string,
  action: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- target descriptor shape varies by action type
  target: any,
  value: string | null,
  resolved?: { strategy?: string; locator?: string } | null,
  platform?: 'android' | 'ios',
): Promise<AppiumActionResult> {
  const base = `${appiumUrl}/session/${sessionId}`;

  if (action === 'tap' || action === 'click') {
    if (target?.bounds) {
      let x, y;
      if (target.bounds.length === 2) {
        x = target.bounds[0];
        y = target.bounds[1];
      } else {
        x = target.bounds[0] + target.bounds[2] / 2;
        y = target.bounds[1] + target.bounds[3] / 2;
      }
      await fetchJson(`${base}/actions`, {
        method: 'POST',
        body: JSON.stringify({
          actions: [
            {
              type: 'pointer',
              id: 'finger1',
              parameters: { pointerType: 'touch' },
              actions: [
                { type: 'pointerMove', duration: 0, x: Math.round(x), y: Math.round(y) },
                { type: 'pointerDown', button: 0 },
                { type: 'pause', duration: 50 },
                { type: 'pointerUp', button: 0 },
              ],
            },
          ],
        }),
      });
      return { result: `Tapped coordinates [${Math.round(x)}, ${Math.round(y)}]` };
    }

    const element = resolved?.strategy
      ? await tryFind(base, resolved.strategy, resolved.locator!)
      : await findElement(base, target);
    if (!element) return { error: `Element not found: ${target?.what || 'unknown'}` };
    await fetchJson(`${base}/element/${element}/click`, { method: 'POST', body: '{}' });
    return { result: `Tapped ${target?.what || 'element'}` };
  }

  if (action === 'long_press') {
    if (!target?.bounds) return { error: 'Long-press target has no coordinates' };
    const [x, y] =
      target.bounds.length === 2
        ? target.bounds
        : [target.bounds[0] + target.bounds[2] / 2, target.bounds[1] + target.bounds[3] / 2];
    const duration = Math.max(300, Number(value || 800));
    await fetchJson(`${base}/actions`, {
      method: 'POST',
      body: JSON.stringify({
        actions: [
          {
            type: 'pointer',
            id: 'finger1',
            parameters: { pointerType: 'touch' },
            actions: [
              { type: 'pointerMove', duration: 0, x: Math.round(x), y: Math.round(y) },
              { type: 'pointerDown', button: 0 },
              { type: 'pause', duration },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ],
      }),
    });
    return {
      result: `Long-pressed coordinates [${Math.round(x)}, ${Math.round(y)}] for ${duration}ms`,
    };
  }

  if (action === 'drag') {
    const from = target?.from_bounds;
    const to = target?.to_bounds;
    if (!from || !to) return { error: 'Drag target has no start/end coordinates' };
    await fetchJson(`${base}/actions`, {
      method: 'POST',
      body: JSON.stringify({
        actions: [
          {
            type: 'pointer',
            id: 'finger1',
            parameters: { pointerType: 'touch' },
            actions: [
              { type: 'pointerMove', duration: 0, x: Math.round(from[0]), y: Math.round(from[1]) },
              { type: 'pointerDown', button: 0 },
              { type: 'pointerMove', duration: 500, x: Math.round(to[0]), y: Math.round(to[1]) },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ],
      }),
    });
    return { result: `Dragged from [${from[0]}, ${from[1]}] to [${to[0]}, ${to[1]}]` };
  }

  if (action === 'pinch') {
    const bounds = target?.bounds;
    const [x, y] =
      bounds?.length === 2
        ? bounds
        : bounds
          ? [bounds[0] + bounds[2] / 2, bounds[1] + bounds[3] / 2]
          : [undefined, undefined];
    const zoomIn = value === 'in';
    const script =
      platform === 'ios'
        ? 'mobile: pinch'
        : zoomIn
          ? 'mobile: pinchOpenGesture'
          : 'mobile: pinchCloseGesture';
    const args =
      platform === 'ios'
        ? [{ scale: zoomIn ? 2 : 0.5, velocity: 1 }]
        : [
            {
              ...(x !== undefined && y !== undefined ? { x: Math.round(x), y: Math.round(y) } : {}),
              percent: 0.5,
              steps: 20,
            },
          ];
    await fetchJson(`${base}/execute/sync`, {
      method: 'POST',
      body: JSON.stringify({ script, args }),
    });
    return { result: `Pinched ${zoomIn ? 'in' : 'out'}` };
  }

  if (action === 'type' || action === 'fill') {
    if (target?.bounds) {
      let x, y;
      if (target.bounds.length === 2) {
        x = target.bounds[0];
        y = target.bounds[1];
      } else {
        x = target.bounds[0] + target.bounds[2] / 2;
        y = target.bounds[1] + target.bounds[3] / 2;
      }
      // Tap first to focus
      await fetchJson(`${base}/actions`, {
        method: 'POST',
        body: JSON.stringify({
          actions: [
            {
              type: 'pointer',
              id: 'finger1',
              parameters: { pointerType: 'touch' },
              actions: [
                { type: 'pointerMove', duration: 0, x: Math.round(x), y: Math.round(y) },
                { type: 'pointerDown', button: 0 },
                { type: 'pause', duration: 50 },
                { type: 'pointerUp', button: 0 },
              ],
            },
          ],
        }),
      });
      // Then type
      await fetchJson(`${base}/actions`, {
        method: 'POST',
        body: JSON.stringify({
          actions: [
            {
              type: 'key',
              id: 'keyboard',
              actions: (value || '')
                .split('')
                .map((char) => ({ type: 'keyDown', value: char }))
                .concat((value || '').split('').map((char) => ({ type: 'keyUp', value: char }))),
            },
          ],
        }),
      });
      return { result: `Typed '${value}' at coordinates [${Math.round(x)}, ${Math.round(y)}]` };
    }

    if (!target || Object.keys(target).length === 0) {
      // Type into active element
      await fetchJson(`${base}/actions`, {
        method: 'POST',
        body: JSON.stringify({
          actions: [
            {
              type: 'key',
              id: 'keyboard',
              actions: (value || '').split('').flatMap((char) => [
                { type: 'keyDown', value: char },
                { type: 'keyUp', value: char },
              ]),
            },
          ],
        }),
      });
      return { result: `Typed '${value}'` };
    }

    const element = resolved?.strategy
      ? await tryFind(base, resolved.strategy, resolved.locator!)
      : await findElement(base, target);
    if (!element) return { error: `Element not found: ${target?.what || 'unknown'}` };
    await fetchJson(`${base}/element/${element}/clear`, { method: 'POST', body: '{}' });
    await fetchJson(`${base}/element/${element}/value`, {
      method: 'POST',
      body: JSON.stringify({ text: value || '' }),
    });
    return { result: `Typed '${value}' into ${target?.what || 'element'}` };
  }

  if (action === 'swipe' || action === 'scroll') {
    // `mobile:scroll` (the previous implementation) is UiAutomator2's *scroll-to-element*
    // command -- it requires a `strategy`+`selector` (or `elementId`) identifying which
    // scrollable container to search, and rejects a bare `direction` with a 400. That error was
    // silently swallowed before fetchJson checked status codes, so every swipe/scroll had been
    // silently doing nothing. A plain directional swipe with no target element needs the W3C
    // Actions API instead -- the same pointer-gesture shape `tap` above already uses, just with
    // a move-while-down between two points rather than a single press. Works identically on
    // iOS and Android since it's the driver-agnostic W3C protocol, not an Appium `mobile: `
    // script name that only one driver recognizes.
    const direction = (target?.context || 'down') as 'up' | 'down' | 'left' | 'right';
    const size = await fetchJson(`${base}/window/size`);
    const width = Number(size?.value?.width) || 1080;
    const height = Number(size?.value?.height) || 1920;

    // Inset from the edges: a gesture starting within ~4pt of the screen edge can trigger an OS
    // navigation gesture (back/home/notification shade) instead of scrolling the app's content.
    const marginX = Math.round(width * 0.1);
    const marginY = Math.round(height * 0.15);

    let startX = width / 2;
    let startY = height / 2;
    let endX = width / 2;
    let endY = height / 2;
    if (direction === 'up') {
      startY = height - marginY;
      endY = marginY;
    } else if (direction === 'down') {
      startY = marginY;
      endY = height - marginY;
    } else if (direction === 'left') {
      startX = width - marginX;
      endX = marginX;
    } else if (direction === 'right') {
      startX = marginX;
      endX = width - marginX;
    }

    await fetchJson(`${base}/actions`, {
      method: 'POST',
      body: JSON.stringify({
        actions: [
          {
            type: 'pointer',
            id: 'finger1',
            parameters: { pointerType: 'touch' },
            actions: [
              { type: 'pointerMove', duration: 0, x: Math.round(startX), y: Math.round(startY) },
              { type: 'pointerDown', button: 0 },
              { type: 'pause', duration: 100 },
              { type: 'pointerMove', duration: 250, x: Math.round(endX), y: Math.round(endY) },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ],
      }),
    });
    return { result: `Swiped ${direction}` };
  }

  if (action === 'press_key') {
    const key = (value || '').toLowerCase();

    if (key === 'back') {
      await fetchJson(`${base}/back`, { method: 'POST', body: '{}' });
    } else if (key === 'home') {
      if (platform === 'ios') {
        await fetchJson(`${base}/execute/sync`, {
          method: 'POST',
          body: JSON.stringify({ script: 'mobile: pressButton', args: [{ name: 'home' }] }),
        });
      } else {
        await fetchJson(`${base}/appium/device/press_keycode`, {
          method: 'POST',
          body: JSON.stringify({ keycode: 3 }),
        });
      }
    } else if (key === 'power') {
      if (platform === 'ios') {
        await fetchJson(`${base}/appium/device/lock`, {
          method: 'POST',
          body: JSON.stringify({ seconds: 0 }),
        });
      } else {
        await fetchJson(`${base}/appium/device/press_keycode`, {
          method: 'POST',
          body: JSON.stringify({ keycode: 26 }),
        });
      }
    }
    return { result: `Pressed ${value}` };
  }

  if (action === 'set_location') {
    if (target?.latitude !== undefined && target?.longitude !== undefined) {
      await fetchJson(`${base}/location`, {
        method: 'POST',
        body: JSON.stringify({
          location: {
            latitude: target.latitude,
            longitude: target.longitude,
            altitude: target.altitude || 0,
          },
        }),
      });
      return { result: `Set location to lat: ${target.latitude}, lon: ${target.longitude}` };
    }
    return { error: 'Missing latitude or longitude for set_location' };
  }

  return { error: `Unknown mobile action: ${action}` };
}

/**
 * Find an element using Appium's WebDriver find strategies.
 * Tries accessibility id first, then text content, then xpath.
 */
/**
 * Find an element using Appium's WebDriver find strategies.
 *
 * iOS uses: accessibility id, name, label, value (via xpath or -ios predicate string)
 * Android uses: accessibility id, text, content-desc (via xpath)
 *
 * We try multiple strategies in order of reliability.
 */
/**
 * Find an element using multiple strategies with progressive simplification.
 *
 * The agent sends descriptions like "Add button to create a new contact"
 * but the actual iOS element label is just "Add". We try the full string
 * first, then progressively shorter/simpler versions.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- target descriptor shape varies by action type
async function findElement(baseUrl: string, target: any): Promise<string | null> {
  const what = target?.what || '';

  // Build a list of search terms — full string first, then simplified versions.
  // "Add button to create a new contact" → ["Add button to create a new contact", "Add button", "Add"]
  const searchTerms = buildSearchTerms(what);

  for (const term of searchTerms) {
    // Strategy 1: accessibility id (exact match)
    const byA11y = await tryFind(baseUrl, 'accessibility id', term);
    if (byA11y) return byA11y;

    // Strategy 2: name attribute
    const byName = await tryFind(baseUrl, 'name', term);
    if (byName) return byName;

    // Strategy 3: iOS predicate string (partial match across label, name, value)
    const safeTerm = term.replace(/"/g, '\\"');
    const predicate = `label CONTAINS "${safeTerm}" OR name CONTAINS "${safeTerm}" OR value CONTAINS "${safeTerm}"`;
    const byPredicate = await tryFind(baseUrl, '-ios predicate string', predicate);
    if (byPredicate) return byPredicate;
  }

  // Strategy 4: type-specific fallbacks
  const lowerWhat = what.toLowerCase();
  if (lowerWhat.includes('button') || lowerWhat.includes('tap') || lowerWhat.includes('click')) {
    // Try finding any button with a matching short label
    const shortLabel = what
      .replace(/\b(button|the|to|a|an|on|in)\b/gi, '')
      .trim()
      .split(/\s+/)[0];
    if (shortLabel) {
      const byBtn = await tryFind(
        baseUrl,
        '-ios predicate string',
        `type == "XCUIElementTypeButton" AND (label CONTAINS "${shortLabel}" OR name CONTAINS "${shortLabel}")`,
      );
      if (byBtn) return byBtn;
    }
  }
  if (lowerWhat.includes('field') || lowerWhat.includes('input') || lowerWhat.includes('text')) {
    // Extract the field name — "First name input field" → "First name"
    const fieldName = what.replace(/\b(input|field|text|the|into|enter)\b/gi, '').trim();
    if (fieldName) {
      const byField = await tryFind(
        baseUrl,
        '-ios predicate string',
        `(type == "XCUIElementTypeTextField" OR type == "XCUIElementTypeSecureTextField") AND (label CONTAINS "${fieldName}" OR name CONTAINS "${fieldName}" OR value CONTAINS "${fieldName}")`,
      );
      if (byField) return byField;
    }
    // Last resort: just find the first visible text field
    const anyField = await tryFind(
      baseUrl,
      'xpath',
      `(//XCUIElementTypeTextField | //XCUIElementTypeSecureTextField)[1]`,
    );
    if (anyField) return anyField;
  }

  return null;
}

/**
 * Build progressively shorter search terms from a description.
 * "Add button to create a new contact" → ["Add button to create a new contact", "Add button", "Add"]
 * "First name input field" → ["First name input field", "First name", "First"]
 */
function buildSearchTerms(what: string): string[] {
  const terms = [what];

  // Remove common filler words and try the shorter version
  const stripped = what
    .replace(
      /\b(to|the|a|an|that|this|into|from|with|for|on|in|of|is|are|was|were|button|field|input|text)\b/gi,
      '',
    )
    .replace(/\s+/g, ' ')
    .trim();
  if (stripped && stripped !== what) {
    terms.push(stripped);
  }

  // Try just the first 1-2 significant words
  const words = what
    .replace(/\b(the|a|an|to|tap|click|enter|type)\b/gi, '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length > 1) {
    terms.push(words.slice(0, 2).join(' '));
  }
  const firstWord = words[0];
  if (firstWord && !terms.includes(firstWord)) {
    terms.push(firstWord);
  }

  // Deduplicate
  return [...new Set(terms)];
}

async function tryFind(baseUrl: string, strategy: string, value: string): Promise<string | null> {
  try {
    const result = await fetchJson(`${baseUrl}/element`, {
      method: 'POST',
      body: JSON.stringify({ using: strategy, value }),
    });
    const el = result?.value?.ELEMENT || result?.value?.['element-6066-11e4-a52e-4f735466cecf'];
    return el || null;
  } catch {
    return null;
  }
}

/**
 * Simple fetch wrapper for Appium WebDriver HTTP API.
 */
const APPIUM_REQUEST_TIMEOUT_MS = 20_000;

/**
 * Touch and key actions get longer: the first one after a fresh XCUITest session also warms up
 * WebDriverAgent's event synthesis and routinely exceeds 20s, while the tap itself still lands.
 * Timing out there reported a failure for an action that had succeeded.
 */
const APPIUM_ACTION_TIMEOUT_MS = 60_000;

/**
 * Session creation gets its own, much longer timeout than every other Appium call (tap/type/
 * swipe/etc, which complete in well under a second once a session exists) -- and that timeout
 * is platform-specific, because the two platforms' cold-start costs are entirely different
 * orders of magnitude:
 *
 * Android (UiAutomator2): the FIRST `/session` call after a device (re)boot took ~11s on its
 * own, measured directly against a real emulator -- UiAutomator2 has to install and start its
 * on-device instrumentation server before it can even respond. 45s leaves healthy margin.
 *
 * iOS (XCUITest): the underlying driver has to compile and install WebDriverAgent (WDA) via a
 * full `xcodebuild build-for-testing` on the FIRST session against a given simulator -- measured
 * directly here, this alone exceeded the 45s Android timeout and was still running. Subsequent
 * sessions against the same already-booted simulator reuse the built WDA and are fast, same as
 * Android, but that first cold build needs several minutes of headroom or every fresh simulator
 * fails with a misleading "Failed to connect" before the build ever finishes.
 */
const APPIUM_SESSION_CREATE_TIMEOUT_MS: Record<'android' | 'ios', number> = {
  android: 45_000,
  ios: 240_000,
};

/**
 * Previously had no timeout (a hung Appium/device response left the request pending forever
 * with nothing to detect it -- the backend's own 60s `send_and_wait` timeout was the only thing
 * that would eventually notice), no status-code check (a 404/500 from Appium still resolved as
 * if it had succeeded, its error body silently returned to the caller as if it were `.value`
 * data), and no retry. Retrying is only safe here for connection-establishment failures
 * (`ECONNREFUSED`) -- those mean Appium never received the request at all, so retrying can't
 * double-apply an action. Any error after the request was actually sent (timeout, reset,
 * malformed response) is surfaced as-is rather than silently retried, since a `tap` or `type`
 * that already reached Appium must never be replayed.
 */
async function fetchJson(
  url: string,
  options?: { method?: string; body?: string },
  attempt = 0,
  timeoutMs = APPIUM_REQUEST_TIMEOUT_MS,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- generic WebDriver JSON response shape not modeled client-side
): Promise<any> {
  try {
    return await new Promise((resolve, reject) => {
      const parsedUrl = new URL(url);
      const req = http.request(
        {
          hostname: parsedUrl.hostname,
          port: parsedUrl.port,
          path: parsedUrl.pathname + parsedUrl.search,
          method: options?.method || 'GET',
          headers: { 'Content-Type': 'application/json' },
          timeout:
            timeoutMs === APPIUM_REQUEST_TIMEOUT_MS && parsedUrl.pathname.endsWith('/actions')
              ? APPIUM_ACTION_TIMEOUT_MS
              : timeoutMs,
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => {
            data += chunk;
          });
          res.on('end', () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- generic WebDriver JSON response shape not modeled client-side
            let parsed: any;
            try {
              parsed = data ? JSON.parse(data) : null;
            } catch (err) {
              reject(
                new Error(
                  `Appium returned malformed JSON (status ${res.statusCode}): ${(err as Error).message}`,
                ),
              );
              return;
            }
            const statusCode = res.statusCode ?? 0;
            if (statusCode >= 400) {
              const message =
                parsed?.value?.message || parsed?.value?.error || JSON.stringify(parsed);
              reject(new Error(`Appium request failed (status ${statusCode}): ${message}`));
              return;
            }
            resolve(parsed);
          });
        },
      );
      req.on('timeout', () => {
        req.destroy(
          new Error(`Appium request to ${parsedUrl.pathname} timed out after ${timeoutMs}ms`),
        );
      });
      req.on('error', reject);
      if (options?.body) req.write(options.body);
      req.end();
    });
  } catch (err) {
    const isConnRefused = (err as NodeJS.ErrnoException)?.code === 'ECONNREFUSED';
    if (isConnRefused && attempt < 2) {
      await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      return await fetchJson(url, options, attempt + 1, timeoutMs);
    }
    throw err;
  }
}
