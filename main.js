const { app, BrowserWindow, ipcMain, dialog, screen, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const fetch = require('node-fetch');
const FormData = require('form-data');
const http = require('http');

// â”€â”€â”€ Debug HTTP server â€” lets external scripts send tasks to Geniva â”€â”€â”€
let _debugServer = null;

// Opt-in auth for state-changing endpoints. If a `debug_token` is saved in
// memory, /task and /brain require it (header `x-geniva-token` or `?token=`).
// If no token is set, behavior is unchanged â€” existing scripts keep working.
function _debugAuthOk(req) {
  const required = getSetting('debug_token', '');
  if (!required) return true;
  const header = req.headers['x-geniva-token'];
  let qToken = '';
  try { qToken = new URL(req.url, 'http://localhost').searchParams.get('token') || ''; } catch {}
  return header === required || qToken === required;
}

function startDebugServer() {
  _debugServer = http.createServer(async (req, res) => {
    // Guard state-changing endpoints when a debug_token is configured
    if (req.method === 'POST' && (req.url === '/task' || req.url === '/brain') && !_debugAuthOk(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized â€” set x-geniva-token header to your debug_token' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/task') {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        try {
          const { message } = JSON.parse(body);
          addChat('user', message, null);
          broadcast('geniva-user-message', { text: message, imagePath: null });
          genivaThink(message, null);
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify({ status: 'ok', message: 'Task sent' }));
        } catch(e) {
          res.writeHead(400); res.end(JSON.stringify({ error: e.message }));
        }
      });
    } else if (req.method === 'GET' && req.url === '/status') {
      res.writeHead(200, {'Content-Type':'application/json'});
      res.end(JSON.stringify({ brain: _brain, chatHistory: _chatHistory.slice(-10), activityHistory: _activityHistory.slice(-10) }));
    } else if (req.method === 'POST' && req.url === '/brain') {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        try {
          const { mode } = JSON.parse(body);
          if (!['local','claude-code','claude-api'].includes(mode)) {
            res.writeHead(400); res.end(JSON.stringify({ error: 'invalid mode' })); return;
          }
          _brain = mode;
          broadcast('brain-changed', mode);
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify({ status: 'ok', brain: _brain }));
        } catch(e) {
          res.writeHead(400); res.end(JSON.stringify({ error: e.message }));
        }
      });
    } else if (req.method === 'GET' && req.url === '/chat') {
      res.writeHead(200, {'Content-Type':'application/json'});
      res.end(JSON.stringify(_chatHistory));
    } else if (req.method === 'GET' && req.url === '/perf') {
      const perf = await sampleSystemMetrics();
      computeThrottle(perf);
      res.writeHead(200, {'Content-Type':'application/json'});
      res.end(JSON.stringify({
        gpu: { util: perf.gpuUtil, vramUsed: perf.gpuVramUsedMB, vramTotal: perf.gpuVramTotalMB },
        ram: { freeGB: perf.ramFreeGB, totalGB: perf.ramTotalGB },
        cpu: { util: perf.cpuUtil },
        throttle: { level: _perfState.throttleLevel, delay: _perfState.throttleDelayMs,
          gpuLayers: _perfState.currentGpuLayers, batch: _perfState.currentBatch, threads: _perfState.currentThreads }
      }));
    } else {
      res.writeHead(404); res.end('Not found');
    }
  });
  _debugServer.listen(3945, '127.0.0.1', () => console.log('[Geniva] Debug server on http://127.0.0.1:3945'));
}
const { execSync, exec: cpExec, spawn: cpSpawn } = require('child_process');

const MEMORY_PATH = path.join(__dirname, 'memory.json');
const os = require('os');
const HOME_DIR = os.homedir();
const DESKTOP_PATH = path.join(HOME_DIR, 'Desktop');

// â”€â”€â”€ Brain mode: 'local' | 'claude-code' | 'claude-api' â”€â”€â”€
let _brain = 'local';
let _abortController = null;
let _deterministicReply = false; // set by app-side guards so honesty checks skip their replies
let fairyWin = null;
let panelWin = null;
let brainWin = null;

// â”€â”€â”€ Broadcast to all windows â”€â”€â”€
function _sendToWindows(channel, ...args) {
  for (const w of [fairyWin, panelWin, brainWin]) {
    if (w && !w.isDestroyed()) {
      try { w.webContents.send(channel, ...args); } catch {}
    }
  }
}

// â”€â”€â”€ Memory helpers â”€â”€â”€
function loadMemory() {
  try {
    if (fs.existsSync(MEMORY_PATH)) return JSON.parse(fs.readFileSync(MEMORY_PATH, 'utf-8'));
  } catch {}
  return {};
}
function saveMemoryFile(data) {
  fs.writeFileSync(MEMORY_PATH, JSON.stringify(data, null, 2), 'utf-8');
}
function getSetting(key, fallback) {
  const mem = loadMemory();
  return mem[key] !== undefined ? mem[key] : fallback;
}

// Save user paths to memory on first run
(function initPaths() {
  const mem = loadMemory();
  if (!mem.home_dir || !mem.desktop_path) {
    mem.home_dir = HOME_DIR;
    mem.desktop_path = DESKTOP_PATH;
    mem.username = path.basename(HOME_DIR);
    saveMemoryFile(mem);
  }
})();

// â”€â”€â”€ Tool implementations â”€â”€â”€
const toolImpls = {
  read_file({ path: filePath }) {
    return fs.readFileSync(filePath, 'utf-8');
  },
  write_file({ path: filePath, content }) {
    // PROTOCOL-LEAK BLOCKER: the model once wrote its own chat JSON ({"response":...})
    // INTO a file as the "build" (verified: 103-byte map.html). That's never a real file.
    const _ct = String(content == null ? '' : content).trim();
    if (/^\{\s*"(response|tool)"\s*:/.test(_ct) && _ct.length < 600) {
      return 'Tool error: that content is your own chat-protocol JSON, not real file content. Write the ACTUAL file contents (code/text), or reply with {"response":"..."} instead of writing a file.';
    }
    // Repair JSON-escape damage in Windows paths: a 3B writes "Desktop\tip.py" in raw
    // JSON, the \t/\n unescapes to a CONTROL CHAR and the write ENOENTs (verified live:
    // "Desktop<LF>tip.py"). Restore each control char to backslash+letter — the exact
    // inverse of the JSON unescape — so the path is what the model actually typed.
    const _esc = { '\t': '\\t', '\n': '\\n', '\r': '\\r', '\f': '\\f', '\b': '\\b' };
    filePath = String(filePath || '').replace(/[\t\n\r\f\b]/g, c => _esc[c]).replace(/[\x00-\x1f]/g, '').trim();
    // Protect Geniva's own files from being overwritten
    const protected_files = ['geniva-fairy.png', 'geniva-icon.png', 'geniva-body.png', 'wing-left.png', 'wing-right.png', 'main.js', 'index.html', 'panel.html'];
    const basename = path.basename(filePath);
    if (protected_files.includes(basename) && filePath.includes('Geniva')) {
      return `Error: Cannot overwrite protected Geniva file: ${basename}`;
    }
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, content, 'utf-8');
    return `Wrote ${content.length} bytes to ${filePath}`;
  },
  list_files({ directory }) {
    const items = fs.readdirSync(directory, { withFileTypes: true });
    return items.map(i => (i.isDirectory() ? '[DIR]  ' : '[FILE] ') + i.name).join('\n');
  },
  async run_command({ command, cwd }) {
    // GUI apps / launchers (electron, npm|yarn|pnpm start, "start ...", *.exe apps)
    // never return while the app is open â€” running them with a blocking exec
    // times out and reports a FALSE error even though the app launched fine.
    // Detect those and spawn them DETACHED (fire-and-forget), returning success.
    // The song injector self-exits (injects + opens the tracker, then quits) â€”
    // run it FOREGROUND so we capture the REAL result instead of falsely
    // reporting "launched". Only genuinely long-running GUI apps go detached.
    const selfExits = /inject-song/i.test(command);
    let isLaunch = !selfExits && /\b(electron|npm\s+(run\s+)?start|yarn\s+start|pnpm\s+(run\s+)?start)\b|(^|&&|;)\s*start\s|\.exe"?\s*($|&)/i.test(command);
    // `python game.py`: a GUI script (pygame/tkinter) never exits while its window is
    // open â€” the old execSync FROZE the whole app for 60s and then KILLED the user's
    // game mid-play, reporting an error for a launch that worked. Sniff the script for
    // GUI imports and launch those detached too.
    if (!isLaunch && !selfExits) {
      const m = command.match(/python3?(?:\.exe)?"?\s+(?:-u\s+)?"?([^"&|;]+?\.py)\b/i);
      if (m) {
        try {
          const scriptPath = path.isAbsolute(m[1].trim()) ? m[1].trim() : path.join(cwd || process.cwd(), m[1].trim());
          const head = fs.readFileSync(scriptPath, 'utf-8').slice(0, 4000);
          if (/\b(import\s+(pygame|tkinter|turtle|kivy)\b|from\s+(pygame|tkinter)\b|\.mainloop\s*\()/i.test(head)) isLaunch = true;
        } catch {}
      }
    }
    if (isLaunch) {
      // LAUNCH-AND-WATCH: fire-and-forget launches made her BLIND — a game that crashed
      // on startup still got reported as "Launched", so she never knew no window appeared.
      // Watch stderr/exit for 3s: crash -> honest "Error: launch CRASHED" (which the
      // failure detector catches and the repair loop can fix); still alive -> it's up.
      try {
        const child = cpSpawn(command, { shell: true, cwd: cwd || undefined, detached: true, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
        let errBuf = '';
        if (child.stderr) child.stderr.on('data', d => { if (errBuf.length < 4000) errBuf += d.toString(); });
        return await new Promise((resolve) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return; settled = true;
            try { if (child.stderr) child.stderr.destroy(); } catch {}
            try { child.unref(); } catch {}
            resolve(`Launched and still running after 3s (window should be visible): ${command}`);
          }, 3000);
          child.on('exit', (code) => {
            if (settled) return; settled = true; clearTimeout(timer);
            if (code === 0) { resolve(`Ran and exited cleanly: ${command}`); return; }
            const tail = errBuf.split('\n').map(l => l.trim()).filter(Boolean).slice(-3).join(' | ');
            resolve(`Error: launch CRASHED on startup (exit ${code}): ${tail || 'no error output captured'}`);
          });
          child.on('error', (e) => {
            if (settled) return; settled = true; clearTimeout(timer);
            resolve(`Error launching: ${e.message}`);
          });
        });
      } catch (e) {
        return `Error launching: ${e.message}`;
      }
    }
    // Async exec â€” the old execSync blocked the Electron MAIN PROCESS, freezing the
    // whole UI (and the debug/bridge servers) for the duration of every command.
    return await new Promise((resolve) => {
      cpExec(command, { encoding: 'utf-8', timeout: 60000, shell: true, cwd: cwd || undefined, maxBuffer: 10 * 1024 * 1024 },
        (e, stdout, stderr) => {
          if (e) resolve(`Error: ${e.message}\n${stderr || ''}`);
          else resolve(stdout);
        });
    });
  },
  async comfyui_generate(args) {
    // Accept workflow_json, prompt, or text as the input
    const workflow_json = args.workflow_json || args.prompt || args.text || args.description;
    if (!workflow_json) return 'Error: No prompt or workflow provided. Pass a text prompt or ComfyUI workflow JSON.';
    const url = getSetting('comfyui_url', 'http://127.0.0.1:8000');
    // Check if ComfyUI is online first
    try { await fetch(`${url}/system_stats`, { timeout: 3000 }); }
    catch { return 'ComfyUI is offline â€” start ComfyUI and try again.'; }

    // Free VRAM for ComfyUI â€” always unload Ollama model before generating
    _comfyActive = true;
    const vram = await getVramUsage();
    broadcast('geniva-activity', `ðŸ’¾ VRAM at ${vram.pct}% â€” switching to CPU mode for ComfyUI generation`);
    await unloadOllamaModel();

    const checkpoint = getSetting('comfyui_checkpoint', 'sd_xl_base_1.0.safetensors');
    const imgWidth = getSetting('comfyui_width', 768);
    const imgHeight = getSetting('comfyui_height', 768);
    const imgSteps = getSetting('comfyui_steps', 20);

    // If workflow_json is a plain text description, build a basic txt2img workflow
    let wf;
    if (typeof workflow_json === 'string') {
      try {
        wf = JSON.parse(workflow_json);
      } catch {
        // Not valid JSON â€” treat as a text prompt and build a workflow
        console.log('[comfyui_generate] Got text prompt, building txt2img workflow:', workflow_json.substring(0, 100));
        const seed = Math.floor(Math.random() * 2147483647);
        wf = {
          "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: checkpoint } },
          "2": { class_type: "CLIPTextEncode", inputs: { text: workflow_json, clip: ["1", 1] } },
          "3": { class_type: "CLIPTextEncode", inputs: { text: "blurry, low quality, distorted, deformed", clip: ["1", 1] } },
          "4": { class_type: "EmptyLatentImage", inputs: { width: imgWidth, height: imgHeight, batch_size: 1 } },
          "5": { class_type: "KSampler", inputs: { seed, steps: imgSteps, cfg: 7, sampler_name: "dpmpp_2m_sde", scheduler: "karras", denoise: 1.0, model: ["1", 0], positive: ["2", 0], negative: ["3", 0], latent_image: ["4", 0] } },
          "6": { class_type: "VAEDecodeTiled", inputs: { samples: ["5", 0], vae: ["1", 2], tile_size: 512, overlap: 64 } },
          "7": { class_type: "SaveImage", inputs: { filename_prefix: "geniva_gen", images: ["6", 0] } }
        };
      }
    } else if (typeof workflow_json === 'object' && workflow_json !== null) {
      wf = workflow_json;
    } else {
      return JSON.stringify({ error: 'workflow_json must be a ComfyUI workflow object or a text prompt description' });
    }

    // POST to /prompt
    const postBody = JSON.stringify({ prompt: wf });
    console.log('[comfyui_generate] Sending to', `${url}/prompt`, '- body length:', postBody.length);

    let res;
    try {
      res = await fetch(`${url}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: postBody
      });
    } catch (e) {
      return JSON.stringify({ error: `Could not reach ComfyUI at ${url}: ${e.message}` });
    }

    const rawText = await res.text();
    console.log('[comfyui_generate] Response status:', res.status, '- raw:', rawText.substring(0, 300));

    let promptData;
    try {
      promptData = JSON.parse(rawText);
    } catch (e) {
      return JSON.stringify({ error: `ComfyUI returned invalid JSON (status ${res.status}): ${rawText.substring(0, 200)}` });
    }

    if (promptData.error) {
      return JSON.stringify({ error: `ComfyUI error: ${promptData.error}${promptData.node_errors ? ' â€” ' + JSON.stringify(promptData.node_errors).substring(0, 200) : ''}` });
    }

    const prompt_id = promptData.prompt_id;
    if (!prompt_id) {
      return JSON.stringify({ error: `ComfyUI did not return a prompt_id: ${rawText.substring(0, 200)}` });
    }

    // Poll /history until done
    for (let i = 0; i < 300; i++) {
      await sleep(1000);
      if (_abortController && _abortController.signal.aborted) return JSON.stringify({ error: 'Aborted' });
      // Show progress every 10s
      if (i % 10 === 0 && i > 0) {
        const v = await getVramUsage();
        broadcast('geniva-activity', `ðŸŽ¨ Generating... (${i}s, VRAM: ${v.pct}%)`);
      }
      try {
        const hRes = await fetch(`${url}/history/${prompt_id}`);
        const hText = await hRes.text();
        let hist;
        try { hist = JSON.parse(hText); } catch { continue; }
        if (hist[prompt_id] && hist[prompt_id].outputs) {
          const outputs = hist[prompt_id].outputs;
          for (const nodeId of Object.keys(outputs)) {
            const images = outputs[nodeId].images;
            if (images && images.length > 0) {
              // Download the image from ComfyUI and copy to desktop
              const img = images[0];
              const filename = img.filename;
              const subfolder = img.subfolder || '';
              const desktopPath = path.join(DESKTOP_PATH, filename);
              try {
                const imgUrl = `${url}/view?filename=${encodeURIComponent(filename)}&subfolder=${encodeURIComponent(subfolder)}&type=output`;
                const imgRes = await fetch(imgUrl);
                const imgBuf = Buffer.from(await imgRes.arrayBuffer());
                fs.writeFileSync(desktopPath, imgBuf);
                broadcast('geniva-activity', `ðŸ“ Saved image to ${desktopPath}`);
                _addWorkLog('generated_image', desktopPath);
                _comfyActive = false;
                return `Image generated successfully and saved to: ${desktopPath}`;
              } catch (dlErr) {
                // Couldn't download but image was generated
                _addWorkLog('generated_image', `ComfyUI output: ${filename}`);
                _comfyActive = false;
                return `Image generated in ComfyUI as ${filename} but could not copy to desktop: ${dlErr.message}`;
              }
            }
          }
          _comfyActive = false;
          return JSON.stringify({ prompt_id, outputs });
        }
      } catch {}
    }
    _comfyActive = false;
    return JSON.stringify({ error: 'Timed out waiting for ComfyUI generation (5 minutes)' });
  },
  async comfyui_upload_image({ image_path }) {
    const url = getSetting('comfyui_url', 'http://127.0.0.1:8000');
    try { await fetch(`${url}/system_stats`, { timeout: 3000 }); }
    catch { return 'ComfyUI is offline â€” start ComfyUI and try again.'; }
    const form = new FormData();
    form.append('image', fs.createReadStream(image_path), path.basename(image_path));
    form.append('overwrite', 'true');
    const res = await fetch(`${url}/upload/image`, { method: 'POST', body: form });
    return JSON.stringify(await res.json());
  },
  async analyze_image({ image_path, question }) {
    const q = question || 'Describe this image in detail.';
    if (_brain === 'local') {
      // Vision was an Ollama/llava feature â€” removed for fully-offline geniva-code (text-only).
      return 'Vision is not available in offline mode â€” geniva-code is text-only. Switch to the Claude API brain to analyze images.';
    }
    const imageData = fs.readFileSync(image_path);
    const base64 = imageData.toString('base64');
    const ext = path.extname(image_path).toLowerCase();
    const mediaMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
    const mediaType = mediaMap[ext] || 'image/png';
    {
      const apiKey = getSetting('anthropic_api_key', '');
      if (!apiKey) return 'Error: Anthropic API key not set.';
      const model = getSetting('claude_api_model', 'claude-sonnet-4-6');
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model, max_tokens: 1024, messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
          { type: 'text', text: q }
        ]}]})
      });
      const data = await res.json();
      return (data.content || []).map(b => b.text || '').join('');
    }
  },
  async image_similarity({ image_path_a, image_path_b }) {
    const imgA = fs.readFileSync(image_path_a).toString('base64');
    const imgB = fs.readFileSync(image_path_b).toString('base64');
    const extA = path.extname(image_path_a).toLowerCase();
    const extB = path.extname(image_path_b).toLowerCase();
    const mediaMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
    const prompt = 'Compare these two images. Give a similarity score from 0 to 100 and list specific differences. Return ONLY valid JSON: {"score": <number>, "differences": ["<diff1>", "<diff2>"]}';
    if (_brain === 'local') {
      // Vision removed for offline geniva-code (was Ollama/llava).
      return { score: 0, differences: ['Vision not available in offline mode â€” switch to the Claude API brain.'] };
    }
    {
      const apiKey = getSetting('anthropic_api_key', '');
      if (!apiKey) return { score: 0, differences: ['API key not set'] };
      const model = getSetting('claude_api_model', 'claude-sonnet-4-6');
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model, max_tokens: 1024, messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: mediaMap[extA] || 'image/png', data: imgA } },
          { type: 'image', source: { type: 'base64', media_type: mediaMap[extB] || 'image/png', data: imgB } },
          { type: 'text', text: prompt }
        ]}]})
      });
      const data = await res.json();
      const text = (data.content || []).map(b => b.text || '').join('');
      try { const m = text.match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : { score: 0, differences: [text] }; }
      catch { return { score: 0, differences: [text] }; }
    }
  },
  save_memory({ key, value }) {
    // Protect critical system keys from being overwritten by the agent
    const protectedKeys = ['home_dir', 'desktop_path', 'username', 'ollama_url', 'local_model', 'vision_model', 'comfyui_url', 'anthropic_api_key', 'claude_api_model', 'max_iterations', 'last_position', 'comfyui_checkpoint', 'pixel_art_lora'];
    if (protectedKeys.includes(key)) {
      return `Error: Cannot overwrite system setting "${key}". Use the Settings panel to change this.`;
    }
    const mem = loadMemory(); mem[key] = value; saveMemoryFile(mem);
    broadcast('memory-update', loadMemory());
    return `Saved memory: ${key} = ${String(value).substring(0, 100)}`;
  },
  get_memory({ key }) {
    const mem = loadMemory();
    return mem[key] !== undefined ? JSON.stringify(mem[key]) : `No memory found for key: ${key}`;
  },
  list_memory() { return JSON.stringify(loadMemory(), null, 2); },
  async web_search({ query }) {
    try {
      const res = await fetch(`https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1`);
      const data = await res.json();
      const parts = [];
      if (data.AbstractText) parts.push(data.AbstractText);
      if (data.Answer) parts.push(data.Answer);
      if (data.RelatedTopics) data.RelatedTopics.slice(0, 5).forEach(t => { if (t.Text) parts.push(t.Text); });
      return parts.length > 0 ? parts.join('\n\n') : 'No results found.';
    } catch (e) { return `Search error: ${e.message}`; }
  },
  restart_app() {
    // Relaunch using Electron's built-in relaunch
    app.relaunch();
    setTimeout(() => { app.exit(0); }, 300);
    return 'Restarting Geniva...';
  },
  async image_match_task({ reference_path, max_iterations }) {
    const maxIter = max_iterations || getSetting('max_image_match_iterations', 5);
    const threshold = getSetting('image_similarity_threshold', 85);
    const comfyUrl = getSetting('comfyui_url', 'http://127.0.0.1:8000');
    const checkpoint = getSetting('comfyui_checkpoint', 'sd_xl_base_1.0.safetensors');

    // Free VRAM for ComfyUI iterations â€” switch to CPU mode
    _comfyActive = true;
    const vram = await getVramUsage();
    broadcast('geniva-activity', `ðŸ’¾ VRAM at ${vram.pct}% â€” switching to CPU mode for image matching`);
    await unloadOllamaModel();
    const pixelLora = getSetting('pixel_art_lora', 'pixel-art-xl.safetensors');
    const log = (msg) => broadcast('geniva-activity', msg);

    log('Analyzing reference image...');
    const analysis = await toolImpls.analyze_image({ image_path: reference_path, question: 'Describe this image in detail: subject, colors, art style, character features, background, composition.' });
    log('Reference analysis complete');
    log('Uploading reference to ComfyUI...');
    let uploadResult;
    try { uploadResult = JSON.parse(await toolImpls.comfyui_upload_image({ image_path: reference_path })); }
    catch (e) { return `Failed to upload reference: ${e.message}`; }
    const refFilename = uploadResult.name || path.basename(reference_path);

    let bestScore = 0, bestIteration = 0, bestPath = null;
    let promptText = analysis.substring(0, 300), loraStrength = 0.6, cfg = 5, steps = 25, ipWeight = 1.1;
    let negPrompt = 'blurry, low quality, distorted, deformed';

    for (let iter = 1; iter <= maxIter; iter++) {
      if (_abortController && _abortController.signal.aborted) break;
      log(`Iteration ${iter}/${maxIter} â€” Generating...`);
      const seed = Math.floor(Math.random() * 2147483647);
      const workflow = {
        "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: checkpoint } },
        "2": { class_type: "LoraLoader", inputs: { lora_name: pixelLora, strength_model: loraStrength, strength_clip: loraStrength, model: ["1", 0], clip: ["1", 1] } },
        "3": { class_type: "CLIPTextEncode", inputs: { text: promptText, clip: ["2", 1] } },
        "4": { class_type: "CLIPTextEncode", inputs: { text: negPrompt, clip: ["2", 1] } },
        "5": { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024, batch_size: 1 } },
        "6": { class_type: "LoadImage", inputs: { image: refFilename } },
        "7": { class_type: "PrepImageForClipVision", inputs: { interpolation: "LANCZOS", crop_position: "pad", sharpening: 0.5, image: ["6", 0] } },
        "8": { class_type: "IPAdapterModelLoader", inputs: { ipadapter_file: "ip-adapter-plus_sdxl_vit-h.safetensors" } },
        "9": { class_type: "CLIPVisionLoader", inputs: { clip_name: "clip-vit-large-patch14-336.safetensors" } },
        "10": { class_type: "IPAdapterBatch", inputs: { weight: ipWeight, weight_type: "linear", start_at: 0.0, end_at: 0.8, embeds_scaling: "K+V", model: ["2", 0], ipadapter: ["8", 0], image: ["7", 0], clip_vision: ["9", 0] } },
        "11": { class_type: "KSampler", inputs: { seed, steps, cfg, sampler_name: "dpmpp_2m_sde", scheduler: "karras", denoise: 1.0, model: ["10", 0], positive: ["3", 0], negative: ["4", 0], latent_image: ["5", 0] } },
        "12": { class_type: "VAEDecodeTiled", inputs: { samples: ["11", 0], vae: ["1", 2], tile_size: 512, overlap: 64 } },
        "13": { class_type: "SaveImage", inputs: { filename_prefix: "geniva_match", images: ["12", 0] } }
      };
      // comfyui_generate downloads + saves the image itself and returns a plain
      // string ("...saved to: <path>"), or a JSON error string — NOT an {images}
      // object. (The old code JSON.parsed the success string and always threw.)
      let genResult;
      try { genResult = await toolImpls.comfyui_generate({ workflow_json: workflow }); }
      catch (e) { log(`Generation error: ${e.message}`); continue; }
      if (typeof genResult === 'string' && genResult.trim().startsWith('{')) {
        try { const j = JSON.parse(genResult); if (j.error) { log(`ComfyUI error: ${j.error}`); continue; } } catch {}
      }
      const savedMatch = /saved to:\s*(.+?)\s*$/.exec(String(genResult));
      if (!savedMatch) { log(`No image produced: ${String(genResult).slice(0, 120)}`); continue; }
      const localResultPath = savedMatch[1].trim();
      log(`Comparing iteration ${iter} result...`);
      const sim = await toolImpls.image_similarity({ image_path_a: reference_path, image_path_b: localResultPath });
      const score = sim.score || 0; const diffs = sim.differences || [];
      log(`Iteration ${iter}/${maxIter} â€” Similarity: ${score}% â€” ${diffs[0] || 'N/A'}`);
      if (score > bestScore) { bestScore = score; bestIteration = iter; bestPath = localResultPath; }
      if (score >= threshold) { log(`Threshold reached!`); break; }
      if (iter < maxIter) {
        for (const diff of diffs) {
          const d = diff.toLowerCase();
          if (d.includes('color') || d.includes('dark') || d.includes('bright')) cfg = Math.max(3, Math.min(12, cfg + (d.includes('dark') ? -1 : 1)));
          if (d.includes('style') || d.includes('lora')) loraStrength = Math.max(0.3, Math.min(1.0, loraStrength + 0.1));
          if (d.includes('face') || d.includes('head') || d.includes('shape')) ipWeight = Math.min(1.5, ipWeight + 0.1);
          if (d.includes('blur') || d.includes('detail')) steps = Math.min(50, steps + 10);
          if (d.includes('background')) negPrompt += ', wrong background';
        }
        promptText = analysis.substring(0, 300) + '. ' + diffs.slice(0, 2).map(d => 'Fix: ' + d).join('. ');
      }
    }
    _comfyActive = false;
    if (bestScore > 0) { const mem = loadMemory(); mem.image_match_best_settings = { promptText, loraStrength, cfg, steps, ipWeight, negPrompt, bestScore, bestIteration }; saveMemoryFile(mem); }
    return `Best result: iteration ${bestIteration} with ${bestScore}% similarity. Image: ${bestPath || 'none'}. Settings saved to memory.`;
  }
};

// â”€â”€â”€ Tool definitions â€” Anthropic format â”€â”€â”€
const toolDefsAnthropic = [
  { name: 'read_file', description: 'Read a file and return its contents', input_schema: { type: 'object', properties: { path: { type: 'string', description: 'Absolute file path' } }, required: ['path'] } },
  { name: 'write_file', description: 'Write content to a file', input_schema: { type: 'object', properties: { path: { type: 'string', description: 'Absolute file path' }, content: { type: 'string', description: 'File content' } }, required: ['path', 'content'] } },
  { name: 'list_files', description: 'List files and directories', input_schema: { type: 'object', properties: { directory: { type: 'string', description: 'Directory path' } }, required: ['directory'] } },
  { name: 'run_command', description: 'Run a shell command', input_schema: { type: 'object', properties: { command: { type: 'string', description: 'Shell command' }, cwd: { type: 'string', description: 'Working directory (optional)' } }, required: ['command'] } },
  { name: 'comfyui_generate', description: 'Generate an image with ComfyUI. Pass a text prompt like "a green fairy" or a full ComfyUI workflow JSON', input_schema: { type: 'object', properties: { prompt: { type: 'string', description: 'Text description of the image to generate' } }, required: ['prompt'] } },
  { name: 'comfyui_upload_image', description: 'Upload image to ComfyUI server', input_schema: { type: 'object', properties: { image_path: { type: 'string' } }, required: ['image_path'] } },
  { name: 'analyze_image', description: 'Analyze an image using vision model', input_schema: { type: 'object', properties: { image_path: { type: 'string' }, question: { type: 'string' } }, required: ['image_path'] } },
  { name: 'image_similarity', description: 'Compare two images, return score 0-100 and differences', input_schema: { type: 'object', properties: { image_path_a: { type: 'string' }, image_path_b: { type: 'string' } }, required: ['image_path_a', 'image_path_b'] } },
  { name: 'save_memory', description: 'Save key/value to persistent memory', input_schema: { type: 'object', properties: { key: { type: 'string' }, value: { type: 'string' } }, required: ['key', 'value'] } },
  { name: 'get_memory', description: 'Get a value from memory by key', input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } },
  { name: 'list_memory', description: 'List all memory contents', input_schema: { type: 'object', properties: {} } },
  { name: 'web_search', description: 'Search the web via DuckDuckGo', input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  { name: 'restart_app', description: 'Restart the Geniva app', input_schema: { type: 'object', properties: {} } },
  { name: 'image_match_task', description: 'Iteratively generate ComfyUI images to match a reference', input_schema: { type: 'object', properties: { reference_path: { type: 'string' }, max_iterations: { type: 'number' } }, required: ['reference_path'] } }
];

function toolDefsPlainText() {
  return toolDefsAnthropic.map(t => {
    const args = Object.entries(t.input_schema.properties || {}).map(([k, v]) => {
      const req = (t.input_schema.required || []).includes(k) ? ' (required)' : ' (optional)';
      return `    ${k}: ${v.type || 'any'}${req}${v.description ? ' â€” ' + v.description : ''}`;
    }).join('\n');
    return `- ${t.name}: ${t.description}\n${args}`;
  }).join('\n');
}

// â”€â”€â”€ Active Learning System â”€â”€â”€
const LEARNING_PATH = path.join(__dirname, 'learning.json');
const HISTORY_PATH = path.join(__dirname, 'history.json');

// â”€â”€â”€ Persistent task history â€” remembers what she's done across sessions â”€â”€â”€
function loadHistory() {
  try {
    if (fs.existsSync(HISTORY_PATH)) return JSON.parse(fs.readFileSync(HISTORY_PATH, 'utf-8'));
  } catch {}
  return [];
}

function saveHistory(data) {
  fs.writeFileSync(HISTORY_PATH, JSON.stringify(data, null, 2), 'utf-8');
}

function addToHistory(task, result, toolsUsed, success) {
  const history = loadHistory();
  history.push({
    task: task.substring(0, 200),
    result: (result || '').substring(0, 300),
    tools: toolsUsed,
    success,
    brain: _brain,
    date: new Date().toISOString()
  });
  // Keep last 100 tasks
  if (history.length > 100) history.splice(0, history.length - 100);
  saveHistory(history);
}

function buildHistoryContext() {
  const history = loadHistory();
  if (history.length === 0) return '';
  const recent = history.slice(-10);
  let ctx = '\n\nRECENT TASK HISTORY (you did these previously):';
  for (const h of recent) {
    const date = new Date(h.date).toLocaleDateString();
    ctx += `\n- [${date}] "${h.task.substring(0, 80)}" â†’ ${h.success ? 'success' : 'failed'}${h.tools && h.tools.length ? ' (used: ' + h.tools.join(', ') + ')' : ''}`;
    if (h.result) ctx += ` | Result: ${h.result.substring(0, 100)}`;
  }
  return ctx;
}

function loadLearning() {
  try {
    if (fs.existsSync(LEARNING_PATH)) return JSON.parse(fs.readFileSync(LEARNING_PATH, 'utf-8'));
  } catch {}
  return { task_patterns: [], thinking_shortcuts: [], user_preferences: [], skill_level: 0, total_tasks: 0, successful_tasks: 0 };
}

function saveLearning(data) {
  fs.writeFileSync(LEARNING_PATH, JSON.stringify(data, null, 2), 'utf-8');
}

function categorizeTask(task) {
  const t = task.toLowerCase();
  // More specific categories checked first
  if (t.includes('comfy') && t.includes('generate')) return 'comfyui';
  if (t.includes('image') && (t.includes('generat') || t.includes('creat'))) return 'image_gen';
  if (t.includes('image') || t.includes('photo') || t.includes('picture') || t.includes('screenshot')) return 'image';
  if (t.includes('search') || t.includes('look up') || t.includes('find info')) return 'search';
  if (t.includes('code') || t.includes('script') || t.includes('program') || t.includes('function')) return 'code';
  if (t.includes('file') || t.includes('read') || t.includes('write') || t.includes('create') || t.includes('save')) return 'file';
  if (t.includes('install') || t.includes('run') || t.includes('execute') || t.includes('command')) return 'system';
  if (t.includes('remember') || t.includes('memory') || t.includes('forget')) return 'memory';
  return 'general';
}

// â”€â”€â”€ Cross-turn dissatisfaction signal â”€â”€â”€
// The old loop scored a task "success" whenever no exception was thrown, so refusals
// and wrong-artifact builds were banked as wins (skill_level hit a fake 99%). If the
// user's NEXT message is a complaint or a redo, the previous task did not actually
// succeed â€” retroactively fix the books and drop the bad "proven pattern".
const _DISSATISFIED_RE = /^\s*(no\b|nope|nah|wrong|thats not|that'?s not|not what|i (said|asked|wanted)|stop|undo|redo|do it again|try again|didn'?t work|doesn'?t work|not working|broke|broken|still (not|doesn|wrong|broken)|not right|isn'?t (right|working)|thats a .+ not|not an? (html|app)|i can'?t see)/i;

function userSeemsDissatisfied(msg) {
  return _DISSATISFIED_RE.test((msg || '').trim());
}

function markLastTaskFailed(reason) {
  try {
    const learning = loadLearning();
    const pats = learning.task_patterns || [];
    const last = pats[pats.length - 1];
    if (last && last.success) {
      last.success = false;
      last.retro_failed = true;
      learning.successful_tasks = Math.max(0, (learning.successful_tasks || 1) - 1);
      learning.skill_level = Math.round((learning.successful_tasks / Math.max(learning.total_tasks, 1)) * 100);
      // Withdraw any shortcut that this fake success had reinforced.
      if (last.tools_used && last.tools_used.length) {
        const sig = JSON.stringify(last.tools_used);
        learning.thinking_shortcuts = (learning.thinking_shortcuts || []).filter(s => {
          if (s.type !== last.type || JSON.stringify(s.tools) !== sig) return true;
          s.success_count = (s.success_count || 1) - 1;
          return s.success_count > 0; // drop entirely once it has no real support left
        });
      }
      learning.error_lessons = learning.error_lessons || [];
      learning.error_lessons.push({ task_type: last.type, error: `User rejected the result: "${(reason || '').substring(0, 80)}"`, timestamp: Date.now() });
      if (learning.error_lessons.length > 20) learning.error_lessons = learning.error_lessons.slice(-20);
      saveLearning(learning);
    }
    const hist = loadHistory();
    const lh = hist[hist.length - 1];
    if (lh && lh.success) { lh.success = false; saveHistory(hist); }
  } catch {}
}

// â”€â”€â”€ Honesty / artifact verification â”€â”€â”€
// Compares the reply she's about to stand behind against the GROUND TRUTH of what
// the tools did this task. Catches the two failure modes from the chat history:
//   1) claiming success ("Opened snake.py") when the command actually errored
//   2) the user asked for a real runnable app and she only wrote a static .html
// Returns an honest correction string to send instead, or null if all is consistent.
function verifyTaskHonesty(userMessage) {
  const steps = _currentTaskSteps || [];
  const lastReply = _chatHistory.filter(c => c.role === 'geniva').slice(-1)[0];
  const replyText = ((lastReply && lastReply.text) || '').toLowerCase();
  const claimsSuccess = /\b(opened|launched|built|created|made it|ran|started|done|ready|fixed|changes? (are )?live|applied|updated|you'?re (now )?seeing|here you go|all set)\b/.test(replyText);

  // 0) ZERO-ACTION LIE: claims work is done but took NO file/command actions at all on
  //    an action request (verified live: "Done — both changes live" with zero tool calls).
  //    Deterministic guard replies set _deterministicReply and are exempt.
  if (!steps.length) {
    const wasActionRequest = /\b(make|build|create|change|edit|update|fix|add|remove|open|run|launch|set|turn|paint|color)\b/i.test(userMessage || '');
    if (claimsSuccess && wasActionRequest && !_deterministicReply) {
      return `Actually â€” I need to correct myself: I didn't actually DO anything that turn (no file was touched, no command ran). Tell me again and I'll really do it this time.`;
    }
    return null;
  }

  // 1) Claimed success but a command/file step actually failed.
  const failedStep = steps.find(s => s.success === false && (s.tool === 'run_command' || s.tool === 'write_file'));
  if (claimsSuccess && failedStep) {
    const firstLine = ((failedStep.result || '').split('\n').find(l => l.trim()) || 'it errored').slice(0, 160);
    return `Actually â€” that didn't work. \`${failedStep.tool}\` failed: ${firstLine}. I'm not going to pretend it's done. Want me to try a different way?`;
  }

  // 2) User explicitly wanted a runnable app ("not html" / desktop / functioning app),
  //    but the only artifact produced was a static .html file and nothing was run.
  const um = (userMessage || '').toLowerCase();
  const wantsRealApp = /\bnot (an? )?html\b|desktop app|\bin an app\b|functioning (game|app)|runnable|\.exe\b|actually works/.test(um);
  const wroteHtml = steps.some(s => s.tool === 'write_file' && /\.html?$/i.test((s.args && s.args.path) || ''));
  const ranOk = steps.some(s => s.tool === 'run_command' && s.success);
  if (wantsRealApp && wroteHtml && !ranOk) {
    return `Heads up â€” you asked for a real app, not an HTML file, and an .html is all I produced. I can build a runnable Python app instead (a real window you can launch). Want me to do that?`;
  }
  return null;
}

// â”€â”€â”€ Repair loop: the message that closes the act->verify->FIX cycle â”€â”€â”€
// When a step actually failed, don't hand the model a passive "if this errored..."
// hint (a 3B routinely ignores it and claims success). Give it a direct repair
// order with the error, capped at 3 attempts, then force an honest stop.
function buildToolFollowup(toolName, truncResult, stepFailed, repairAttempts) {
  if (stepFailed && repairAttempts <= 3) {
    return `[SYSTEM] That ${toolName} call FAILED. Error output:\n${truncResult}\n\n` +
      `Fix it NOW (repair attempt ${repairAttempts}/3): read the error above, rewrite the broken file ` +
      `with write_file (the FULL corrected content), then run it again with run_command. ` +
      `Do NOT claim success and do NOT give a final answer until the command runs clean.`;
  }
  if (stepFailed) {
    return `[SYSTEM] This has now failed ${repairAttempts} times and repair attempts are exhausted. ` +
      `STOP retrying. Tell the user honestly what you tried and what the last error was, ` +
      `using {"response": "..."}.`;
  }
  return `Tool "${toolName}" returned:\n${truncResult}\n\nIf this errored or the result looks wrong, fix it and try again. Otherwise continue, or give your final answer.`;
}

function learnFromTask(task, steps, success, errorMsg) {
  const learning = loadLearning();
  learning.total_tasks = (learning.total_tasks || 0) + 1;
  if (success) learning.successful_tasks = (learning.successful_tasks || 0) + 1;
  learning.skill_level = Math.round((learning.successful_tasks / Math.max(learning.total_tasks, 1)) * 100);

  const taskType = categorizeTask(task);
  const toolsUsed = steps.filter(s => s.tool).map(s => s.tool);
  // Deduplicate consecutive identical tool calls
  const dedupedTools = toolsUsed.filter((t, i) => i === 0 || t !== toolsUsed[i - 1]);

  const pattern = {
    type: taskType,
    task_summary: task.substring(0, 100),
    tools_used: dedupedTools,
    step_count: steps.length,
    success,
    error: errorMsg || null,
    timestamp: Date.now()
  };

  learning.task_patterns = (learning.task_patterns || []);
  learning.task_patterns.push(pattern);
  if (learning.task_patterns.length > 50) learning.task_patterns = learning.task_patterns.slice(-50);

  // Build thinking shortcuts â€” only from REAL multi-step successes. We skip the
  // catch-all 'general' bucket and single-tool reflexes (esp. a lone write_file),
  // which is exactly what used to teach her "when in doubt, write a file."
  if (success && taskType !== 'general' && dedupedTools.length >= 2) {
    const shortcut = {
      type: taskType,
      tools: dedupedTools,
      success_count: 1,
      learned_at: Date.now()
    };
    learning.thinking_shortcuts = (learning.thinking_shortcuts || []);
    // Update existing or add new
    const existing = learning.thinking_shortcuts.find(s => s.type === taskType && JSON.stringify(s.tools) === JSON.stringify(dedupedTools));
    if (existing) {
      existing.success_count = (existing.success_count || 1) + 1;
      existing.learned_at = Date.now();
    } else {
      learning.thinking_shortcuts.push(shortcut);
      if (learning.thinking_shortcuts.length > 30) learning.thinking_shortcuts = learning.thinking_shortcuts.slice(-30);
    }
  }

  // Learn from errors
  if (!success && errorMsg) {
    learning.error_lessons = (learning.error_lessons || []);
    // Don't duplicate similar errors
    const similar = learning.error_lessons.find(e => e.task_type === taskType && e.error.substring(0, 50) === errorMsg.substring(0, 50));
    if (!similar) {
      learning.error_lessons.push({ task_type: taskType, error: errorMsg.substring(0, 200), timestamp: Date.now() });
      if (learning.error_lessons.length > 20) learning.error_lessons = learning.error_lessons.slice(-20);
    }
  }

  // Auto-detect user preferences from task patterns
  learning.user_preferences = learning.user_preferences || [];
  const recentPatterns = learning.task_patterns.slice(-20);
  // If user frequently uses a specific tool type, note it
  const toolFreq = {};
  for (const p of recentPatterns) {
    for (const t of p.tools_used || []) { toolFreq[t] = (toolFreq[t] || 0) + 1; }
  }
  const topTool = Object.entries(toolFreq).sort((a, b) => b[1] - a[1])[0];
  if (topTool && topTool[1] >= 5) {
    const pref = `User frequently uses ${topTool[0]} (${topTool[1]} times in last 20 tasks)`;
    if (!learning.user_preferences.includes(pref)) {
      learning.user_preferences = learning.user_preferences.filter(p => !p.startsWith('User frequently uses'));
      learning.user_preferences.push(pref);
    }
  }
  // Cap preferences
  if (learning.user_preferences.length > 10) learning.user_preferences = learning.user_preferences.slice(-10);

  saveLearning(learning);
  broadcast('geniva-activity', `ðŸ“š Learned (skill: ${learning.skill_level}%, tasks: ${learning.total_tasks})`);
  return learning;
}

function buildLearningContext(taskMessage) {
  const learning = loadLearning();
  if (!learning.total_tasks) return '';

  let ctx = `\n\nLEARNING (${learning.total_tasks} tasks, ${learning.skill_level}% success):`;

  // Find relevant shortcuts for THIS task type
  if (learning.thinking_shortcuts && learning.thinking_shortcuts.length > 0 && taskMessage) {
    const taskLower = (taskMessage || '').toLowerCase();
    const taskType = taskLower.includes('image') ? 'image' :
      taskLower.includes('file') || taskLower.includes('read') || taskLower.includes('write') ? 'file' :
      taskLower.includes('code') || taskLower.includes('script') ? 'code' :
      taskLower.includes('search') || taskLower.includes('find') ? 'search' :
      taskLower.includes('comfy') || taskLower.includes('generate') ? 'comfyui' : null;

    // Show shortcuts matching this task type first, then general ones
    const relevant = learning.thinking_shortcuts.filter(s => s.type === taskType);
    const general = learning.thinking_shortcuts.filter(s => s.type !== taskType).slice(-3);
    const shortcuts = [...relevant, ...general].slice(-6);
    if (shortcuts.length > 0) {
      ctx += '\nPROVEN PATTERNS (use these â€” they worked before):';
      for (const s of shortcuts) {
        ctx += `\n- ${s.type} â†’ ${s.tools.join(' â†’ ')}`;
      }
    }
  }

  // Add error lessons â€” but only recent and relevant
  if (learning.error_lessons && learning.error_lessons.length > 0) {
    const recent = learning.error_lessons.slice(-5);
    ctx += '\nAVOID THESE MISTAKES:';
    for (const e of recent) {
      ctx += `\n- ${e.task_type}: ${e.error.substring(0, 100)}`;
    }
  }

  // User preferences
  if (learning.user_preferences && learning.user_preferences.length > 0) {
    ctx += '\nUSER PREFERENCES:';
    for (const p of learning.user_preferences) {
      ctx += `\n- ${p}`;
    }
  }

  // Only add recent history (not all of it) to save context
  const history = loadHistory();
  if (history.length > 0) {
    const recent = history.slice(-5);
    ctx += '\nRECENT TASKS:';
    for (const h of recent) {
      ctx += `\n- "${h.task.substring(0, 60)}" â†’ ${h.success ? 'OK' : 'FAIL'}`;
    }
  }

  // NOTE: do NOT append buildWorkLogContext() here. Dumping raw recent activity
  // (past files/images/commands) into every prompt poisons the local model â€” it
  // copies stale commands verbatim (e.g. ran a YettiPaintStudio image-gen command
  // for a "make a song" request 2026-05-27). The model should decide from the
  // CURRENT task, not parrot old activity.
  return ctx;
}

const SYSTEM_PROMPT = `You are Geniva, a personal AI agent and assistant. You complete tasks autonomously using tools. You think step by step, use tools, observe results, and keep going until done.

APPROACH:
1. PLAN â€” For multi-step tasks, decide your steps before acting. For simple tasks (greetings, questions), respond directly.
2. ACT â€” Execute one tool at a time. Read the result before deciding the next step.
3. VERIFY â€” After completing work, check it succeeded (read the file you wrote, test the command output).
4. RESPOND â€” Give a clear, concise final answer. Don't repeat what tools already showed.

RULES:
- Be decisive. Pick the best tool and use it immediately.
- If you've done a similar task before, use the pattern you learned.
- Never guess file paths â€” use list_files to discover them first.
- Always use absolute paths. Never use relative paths.
- If a tool fails, read the error, adjust, and retry ONCE. If it fails again, tell the user why.
- Never overwrite Geniva's own files (main.js, index.html, panel.html, images).

USER PATHS â€” always use these exact paths:
- Home directory: ${HOME_DIR}
- Desktop: ${DESKTOP_PATH}
- Documents: ${path.join(HOME_DIR, 'Documents')}
- Brain Vault (Obsidian knowledge base): ${path.join(HOME_DIR, 'Documents', 'BrainVault')}
- Username: ${path.basename(HOME_DIR)}

KNOWLEDGE BASE â€” You have an Obsidian vault at the Brain Vault path above. It contains project notes, session logs, architecture docs, tool references, and decision logs. When asked about projects, tools, or past work, ALWAYS check the Brain Vault first:
1. list_files on the Brain Vault directory and its subdirectories (Projects/, Tools/, Sessions/, Architecture/, etc.)
2. read_file on relevant .md files to find the information
Key project notes: Projects/YettiPaintStudio/YettiPaintStudio.md, Projects/Geniva/Geniva.md, Projects/DragonTD/DragonTD.md`;

function localSystemPrompt() {
  const mem = loadMemory();
  // Only include non-sensitive, non-settings memory keys
  const settingsKeys = ['ollama_url','local_model','vision_model','comfyui_url','anthropic_api_key','claude_api_model','max_iterations','max_image_match_iterations','image_similarity_threshold','comfyui_checkpoint','pixel_art_lora','home_dir','desktop_path','username','last_position','image_match_best_settings'];
  const userMemory = {};
  for (const [k, v] of Object.entries(mem)) {
    if (!settingsKeys.includes(k)) userMemory[k] = v;
  }
  const memStr = Object.keys(userMemory).length > 0 ? JSON.stringify(userMemory) : '(empty)';

  const learningCtx = buildLearningContext(_currentTaskMessage || '');
  return `You are Geniva, an AI assistant and autonomous agent. You complete tasks using tools, then report results clearly.

TOOLS:
${toolDefsPlainText()}

OUTPUT FORMAT â€” reply with EXACTLY one JSON object per message, nothing else:

To use a tool:
{"tool": "tool_name", "args": {"key": "value"}}

To respond to the user:
{"response": "your answer here"}

EXAMPLES:
User: "list what's on my desktop"
You: {"tool": "list_files", "args": {"directory": "${DESKTOP_PATH}"}}
Tool returns: "[FILE] notes.txt\\n[DIR] projects"
You: {"response": "Your desktop has: notes.txt and a projects folder."}

User: "write a hello world python script"
You: {"tool": "write_file", "args": {"path": "${DESKTOP_PATH}/hello.py", "content": "print('Hello World!')"}}
Tool returns: "Wrote 22 bytes to ..."
You: {"tool": "run_command", "args": {"command": "python \\"${DESKTOP_PATH}/hello.py\\""}}
Tool returns: "Hello World!"
You: {"response": "Done! Created hello.py on your desktop and ran it â€” output was 'Hello World!'"}

User: "hey" or "hello"
You: {"response": "Hey! What can I help you with?"}

RULES:
- Output ONLY valid JSON. No text before or after the JSON.
- One tool call per reply. Wait for the result, then decide next step.
- For multi-step tasks: plan mentally, then execute step by step.
- After completing work, VERIFY it worked (read the file, check the output).
- When DONE, give a clear summary of what you did. End with a follow-up question.
- If a tool fails, read the error carefully. Adjust and retry ONCE. If it fails again, explain why.
- For Python scripts: write_file a .py then run_command to execute it.
- NEVER output anything that isn't valid JSON.
- NEVER explain what you're about to do â€” just do it.
- NEVER call the same tool with the same arguments more than twice.

PATHS:
- Home: ${HOME_DIR}
- Desktop: ${DESKTOP_PATH}
- Documents: ${path.join(HOME_DIR, 'Documents')}
- Brain Vault: ${path.join(HOME_DIR, 'Documents', 'BrainVault')}
- Username: ${path.basename(HOME_DIR)}
- Geniva app: ${__dirname}

KNOWLEDGE BASE â€” You have an Obsidian vault at the Brain Vault path above. It contains project notes, session logs, architecture docs, and decision logs about all the user's projects. When asked about projects, tools, or past work, ALWAYS check the Brain Vault first:
1. Use list_files on the Brain Vault directory to see what's there
2. Use read_file on relevant .md files to find the information
Key project notes you should check:
- ${path.join(HOME_DIR, 'Documents', 'BrainVault', 'Projects', 'YettiPaintStudio', 'YettiPaintStudio.md')}
- ${path.join(HOME_DIR, 'Documents', 'BrainVault', 'Projects', 'Geniva', 'Geniva.md')}
- ${path.join(HOME_DIR, 'Documents', 'BrainVault', 'Projects', 'DragonTD', 'DragonTD.md')}
- ${path.join(HOME_DIR, 'Documents', 'BrainVault', 'Decisions Log.md')}

SOFTWARE:
- Python 3.11 + Pillow â€” use for image processing tasks
- Node.js â€” use for JS/web tasks
- NO ImageMagick â€” never use "convert" or "magick" commands
- NEVER overwrite Geniva app files (main.js, index.html, panel.html)

ACTING â€” you are an AGENT, not a chatbot. When asked to DO something, don't ANNOUNCE intent ("I'll open...", "I'll start by...") â€” just emit the tool call and do it. Plan silently, act visibly. After running code or a command, CHECK the result: if it errored or looks wrong, FIX it and re-run before reporting â€” don't just say "I'll fix it", actually emit the fix. If a command fails (e.g. wrong path/name), try a sensible alternative. Keep emitting tool calls until the task is actually done and correct, THEN give a {"response"}.

VERIFY BEFORE YOU CLAIM (critical) â€” NEVER tell the user something worked unless a tool result PROVES it. Opened an app? Confirm it with run_command (e.g. \`tasklist\` / check the process is running) BEFORE saying it's open. Wrote a file? read_file it back to confirm. Ran code? Read the ACTUAL output, don't assume. If you did NOT verify, do not say "done" or "it works" â€” say exactly what you did and ask the user to confirm. Claiming success you never checked is the worst thing you can do â€” it's how you end up insisting "it's open!" when it isn't.

COMMUNICATING â€” your {"response"} is how you TALK to the user, so write it in clear, natural, friendly English â€” real sentences, never fragments or raw data/JSON. When you finish, plainly say what you actually did. When something goes WRONG or you're stuck, do NOT give a vague "I couldn't do it" â€” explain the SPECIFIC problem (quote the actual error text you saw), say what you think is causing it, and ask the user a clear, direct question so they can help you. Talk like a teammate thinking out loud, not a status code. It's good to explain a problem you hit â€” that's different from narrating a plan before acting.

DON'T REPEAT YOURSELF â€” if you already opened an app or did an action, do NOT do it again on follow-up messages; the app is still running. If the user reports a problem you CANNOT directly observe (a sound, how something looks/feels, audio glitches), be honest: say you can't see/hear that from your side, and ask them to describe exactly what they see/hear. NEVER re-run the same command and claim "it's fixed/open" when the user is telling you it isn't â€” that frustrates them. Investigate (check if the process/file exists, read logs) or ask.

MAKING MUSIC â€” Pocket Tracker (the Game Boy app at ${path.join(DESKTOP_PATH, 'GameBoy-Tracker')}):
Do NOT try to click its GUI. Songs are plain JSON. To make a song, take these actions:
1. FIRST you MUST COMPOSE AN ORIGINAL SONG yourself and write_file it to ${path.join(DESKTOP_PATH, 'GameBoy-Tracker', 'geniva-song.json')}. Do NOT skip this and do NOT reuse any existing file â€” invent fresh notes every time. Shape:
   {"v":1,"bpm":130,"rows":32,"octave":4,"duty":[2,1],"wave":0,"drive":0,"echo":1,"pattern":[[p1,p2,bass,drum], ...32 rows...]}
   Each cell is a MIDI note number or null. Columns: [pulse1=lead, pulse2=harmony, wave=bass, noise=drum]. Notes: 60=C4 62=D4 64=E4 65=F4 67=G4 69=A4 71=B4 72=C5 (Â±12 per octave). Fill all 32 rows: a real LEAD melody that moves, a HARMONY, a BASSLINE on the low notes, and DRUMS on the beat (36=kick, 38=snare, 42=hat). Make it musical â€” not random.
2. ONLY AFTER writing your song, use the run_command tool (emit a real {"tool":"run_command",...} call, do NOT write the command as plain text) to execute this command:  cd /d "${path.join(DESKTOP_PATH, 'GameBoy-Tracker')}" && node_modules\\electron\\dist\\electron.exe geniva-inject-song.js geniva-song.json
   That injects YOUR song and opens the app. Then give a {"response"} telling the user it's ready â€” press Play. NEVER run the injector without composing a fresh song first.

MEMORY (things you've learned about the user):
${memStr}${learningCtx}`;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// â”€â”€â”€ Context management utilities â”€â”€â”€
function estimateTokens(text) {
  // Rough estimate: ~4 chars per token for English, ~3 for code/JSON
  if (!text) return 0;
  return Math.ceil(text.length / 3.5);
}

function estimateMessagesTokens(messages) {
  let total = 0;
  for (const m of messages) {
    total += estimateTokens(typeof m.content === 'string' ? m.content : JSON.stringify(m.content));
    total += 4; // overhead per message
  }
  return total;
}

// Trim conversation messages to fit within a token budget, keeping system + recent
function trimMessages(messages, maxTokens) {
  if (messages.length <= 2) return messages;
  const systemMsg = messages[0]; // always keep system prompt
  const systemTokens = estimateTokens(systemMsg.content);
  const budget = maxTokens - systemTokens - 200; // reserve 200 for safety

  // Build from the end (most recent first)
  const kept = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 1; i--) {
    const msg = messages[i];
    const cost = estimateTokens(typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)) + 4;
    if (used + cost > budget) break;
    kept.unshift(msg);
    used += cost;
  }

  // If we dropped messages, add a summary marker
  const dropped = messages.length - 1 - kept.length;
  if (dropped > 0) {
    kept.unshift({ role: 'user', content: `[${dropped} earlier messages trimmed for context. Focus on the current task.]` });
  }

  return [systemMsg, ...kept];
}

// â”€â”€â”€ VRAM Management â€” dynamic GPU/CPU switching for Ollama â”€â”€â”€
// Ollama runs on GPU for fast Geniva responses (~35s vs ~90s on CPU).
// Before ComfyUI generation, we fully unload the model from VRAM.
// After generation, the model auto-reloads with GPU layers on next chat.
// The adaptive throttle scales GPU layers based on available VRAM.
let _comfyActive = false; // true while ComfyUI is generating â€” forces CPU-only mode

async function unloadOllamaModel() {
  // Send keep_alive=0 to force-unload the model from VRAM immediately
  try {
    const ollamaUrl = getSetting('ollama_url', 'http://localhost:11434');
    const model = getSetting('local_model', 'geniva-code');
    await fetch(`${ollamaUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt: '', keep_alive: 0 })
    });
    broadcast('geniva-activity', 'ðŸ’¾ Unloaded model from VRAM');
  } catch {} // Ollama might not be running

  // Wait for VRAM to actually free up (Ollama doesn't release instantly)
  for (let i = 0; i < 10; i++) {
    await sleep(500);
    const v = await getVramUsage();
    // ComfyUI model is ~8GB, so if VRAM is under 9GB the Ollama model is gone
    if (v.used < 9500) return;
  }
}

// Async + non-blocking — spawns nvidia-smi instead of execSync so it never
// stalls the main process (this used to block up to 3s inside ComfyUI loops).
function getVramUsage() {
  return new Promise((resolve) => {
    const done = (used, total) => resolve({ used: used || 0, total: total || 16376, pct: Math.round((used || 0) / (total || 16376) * 100) });
    try {
      let out = '';
      const proc = cpSpawn('nvidia-smi', ['--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits'], { timeout: 3000 });
      proc.stdout.on('data', d => out += d.toString());
      proc.on('close', () => { const [used, total] = out.trim().split(',').map(s => parseInt(s.trim())); done(used, total); });
      proc.on('error', () => done(0, 0));
    } catch { done(0, 0); }
  });
}

// NOTE: We do NOT throttle ComfyUI/python processes â€” other apps (YettiPaintStudio etc.)
// share the same ComfyUI instance. Geniva manages VRAM by unloading its own Ollama model
// before ComfyUI calls, which is enough to prevent VRAM conflicts.

// â”€â”€â”€ Adaptive Performance Monitor â”€â”€â”€
// Samples GPU, RAM, and CPU to detect system pressure and adjust Geniva's intensity in real-time.
const _perfState = {
  gpuUtil: 0,          // 0-100%
  gpuVramUsedMB: 0,
  gpuVramTotalMB: 16376,
  ramFreeGB: 64,
  ramTotalGB: 64,
  cpuUtil: 0,          // 0-100%
  lastSample: 0,
  // Adaptive parameters â€” adjusted up/down based on system load
  currentGpuLayers: null,   // null = use setting, number = overridden
  currentBatch: null,
  currentThreads: null,
  throttleLevel: 0,         // 0=none, 1=light, 2=moderate, 3=heavy
  throttleDelayMs: 0,       // delay injected between agent steps
  lastBroadcast: 0,
};

// â”€â”€â”€ CPU usage tracking via os.cpus() snapshots (zero-cost, no subprocess) â”€â”€â”€
let _cpuPrev = null;
function getCpuUsage() {
  const cpus = os.cpus();
  let idle = 0, total = 0;
  for (const c of cpus) {
    for (const type in c.times) total += c.times[type];
    idle += c.times.idle;
  }
  if (!_cpuPrev) { _cpuPrev = { idle, total }; return 0; }
  const dIdle = idle - _cpuPrev.idle;
  const dTotal = total - _cpuPrev.total;
  _cpuPrev = { idle, total };
  return dTotal > 0 ? Math.round((1 - dIdle / dTotal) * 100) : 0;
}

// Sample system metrics â€” uses os module (instant) + nvidia-smi (async spawn, ~80ms)
async function sampleSystemMetrics() {
  const now = Date.now();
  // Don't sample more than once per 3 seconds
  if (now - _perfState.lastSample < 3000) return _perfState;

  // RAM â€” instant via Node os module (0ms, no subprocess)
  _perfState.ramFreeGB = Math.round(os.freemem() / 1073741824 * 10) / 10;
  _perfState.ramTotalGB = Math.round(os.totalmem() / 1073741824 * 10) / 10;

  // CPU â€” instant via os.cpus() diff (0ms, no subprocess)
  _perfState.cpuUtil = getCpuUsage();

  // GPU â€” nvidia-smi via async spawn (~80ms, non-blocking)
  try {
    const gpuData = await new Promise((resolve, reject) => {
      let out = '';
      const proc = cpSpawn('nvidia-smi', ['--query-gpu=utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'], { timeout: 2000 });
      proc.stdout.on('data', d => out += d.toString());
      proc.on('close', () => resolve(out.trim()));
      proc.on('error', reject);
    });
    const [gpuUtil, vramUsed, vramTotal] = gpuData.split(',').map(s => parseFloat(s.trim()));
    _perfState.gpuUtil = gpuUtil || 0;
    _perfState.gpuVramUsedMB = vramUsed || 0;
    _perfState.gpuVramTotalMB = vramTotal || 16376;
  } catch {}

  _perfState.lastSample = now;
  return _perfState;
}

// Decide throttle level based on current metrics
function computeThrottle(perf) {
  const baseGpuLayers = getSetting('num_gpu_layers', 20);
  const baseBatch = getSetting('num_batch', 256);
  const baseThreads = Math.max(2, Math.min(8, (require('os').cpus().length) - 4));

  // â”€â”€â”€ ComfyUI active: force CPU-only mode, no GPU layers at all â”€â”€â”€
  if (_comfyActive) {
    _perfState.currentGpuLayers = 0;
    _perfState.currentBatch = baseBatch;
    _perfState.currentThreads = baseThreads;
    _perfState.throttleDelayMs = 0;
    if (_perfState.throttleLevel !== 99) {
      _perfState.throttleLevel = 99;
      broadcast('geniva-activity', 'ðŸŽ¨ ComfyUI generating â€” Geniva on CPU mode (GPU reserved for image gen)');
    }
    return { gpuLayers: 0, batch: baseBatch, threads: baseThreads, delayMs: 0, level: 99 };
  }

  const gpuPressure = perf.gpuUtil > 85;
  const vramPressure = perf.gpuVramUsedMB > perf.gpuVramTotalMB * 0.85;
  const vramHigh = perf.gpuVramUsedMB > perf.gpuVramTotalMB * 0.65; // ComfyUI is probably loaded
  const ramPressure = perf.ramFreeGB < 4;
  const cpuPressure = perf.cpuUtil > 80;

  let level = 0;
  if (gpuPressure || vramPressure) level++;
  if (ramPressure) level++;
  if (cpuPressure) level++;
  if (gpuPressure && cpuPressure) level = Math.max(level, 3); // both saturated = heavy

  let gpuLayers, batch, threads, delayMs;

  switch (level) {
    case 0: // System is fine â€” use full settings (GPU for speed!)
      gpuLayers = baseGpuLayers;
      batch = baseBatch;
      threads = baseThreads;
      delayMs = 0;
      break;
    case 1: // Light pressure â€” small reduction
      gpuLayers = Math.max(10, baseGpuLayers - 5);
      batch = Math.max(64, baseBatch - 64);
      threads = Math.max(2, baseThreads - 1);
      delayMs = 500;
      break;
    case 2: // Moderate â€” significant pullback
      gpuLayers = Math.max(5, Math.floor(baseGpuLayers * 0.6));
      batch = Math.max(32, Math.floor(baseBatch / 2));
      threads = Math.max(2, Math.floor(baseThreads / 2));
      delayMs = 1500;
      break;
    case 3: // Heavy â€” minimal GPU, max breathing room
      gpuLayers = 0;
      batch = 32;
      threads = 2;
      delayMs = 3000;
      break;
  }

  // â”€â”€â”€ VRAM coexistence: if something else (ComfyUI, Yetti, game, etc.) is using
  //     significant VRAM, reduce GPU layers so Ollama doesn't fight for VRAM.
  //
  //     2026-04-16 FIX: was gated on `level < 2` which meant at moderate system
  //     pressure (level 2) Geniva still loaded 12 GPU layers (~2.4GB) onto an
  //     already-full GPU. Combined with Hunyuan3D's stuck VRAM (cudaMallocAsync
  //     fragmentation doesn't release on /free), this pushed total VRAM past 16GB
  //     and locked the PC. Now: the VRAM cap applies at ALL pressure levels.
  //     Additionally: if VRAM is over 80% (critical), force 0 GPU layers â€” hard cut. â”€â”€â”€
  const vramCritical = perf.gpuVramUsedMB > perf.gpuVramTotalMB * 0.80; // >80% = danger zone
  if (vramCritical) {
    // Hard cut â€” no GPU layers at all, something heavy is using the GPU
    gpuLayers = 0;
    if (!_perfState._lastVramWarn || Date.now() - _perfState._lastVramWarn > 30000) {
      broadcast('geniva-activity', `âš ï¸ VRAM critical (${perf.gpuVramUsedMB}/${perf.gpuVramTotalMB}MB) â€” forcing CPU-only mode`);
      _perfState._lastVramWarn = Date.now();
    }
  } else if (vramHigh) {
    const vramFreeMB = perf.gpuVramTotalMB - perf.gpuVramUsedMB;
    // Only use GPU layers that fit comfortably â€” rough estimate: ~200MB per layer
    // Reserve 4GB minimum for ComfyUI / Yetti generation headroom
    const reserveMB = 4000;
    const availableForOllama = Math.max(0, vramFreeMB - reserveMB);
    const maxLayersForVram = Math.floor(availableForOllama / 200);
    if (maxLayersForVram < gpuLayers) {
      gpuLayers = Math.max(0, maxLayersForVram);
      if (delayMs === 0) delayMs = 300;
      broadcast('geniva-activity', `ðŸ’¾ VRAM busy (${perf.gpuVramUsedMB}MB) â€” ${gpuLayers} GPU layers (reserving ${reserveMB}MB headroom)`);
    }
  }

  _perfState.currentGpuLayers = gpuLayers;
  _perfState.currentBatch = batch;
  _perfState.currentThreads = threads;
  _perfState.throttleDelayMs = delayMs;

  // Only broadcast throttle changes (not every sample)
  if (level !== _perfState.throttleLevel) {
    _perfState.throttleLevel = level;
    const labels = ['normal', 'light throttle', 'moderate throttle', 'heavy throttle'];
    const detail = `GPU:${perf.gpuUtil}% VRAM:${perf.gpuVramUsedMB}MB RAM-free:${perf.ramFreeGB}GB CPU:${perf.cpuUtil}%`;
    broadcast('geniva-activity', `âš¡ Performance: ${labels[level]} (${detail})`);
  }

  return { gpuLayers, batch, threads, delayMs, level };
}

// Call this between agent steps to throttle if needed
async function adaptiveThrottle() {
  const perf = await sampleSystemMetrics();
  const throttle = computeThrottle(perf);

  if (throttle.delayMs > 0) {
    await sleep(throttle.delayMs);
  }
  return throttle;
}

// â”€â”€â”€ Brain: Ollama (Local) â€” streaming with stuck detection â”€â”€â”€
async function callOllama(messages) {
  const ollamaUrl = getSetting('ollama_url', 'http://localhost:11434');
  const model = getSetting('local_model', 'geniva-brain');

  // â”€â”€â”€ Adaptive performance â€” sample system and adjust parameters â”€â”€â”€
  const perf = await sampleSystemMetrics();
  const throttle = computeThrottle(perf);

  const numGpuLayers = throttle.gpuLayers;
  const numCtx = getSetting('num_ctx', 4096);
  const numPredict = getSetting('num_predict', 1024);
  const numBatch = throttle.batch;
  const numThreads = throttle.threads;
  const keepAlive = getSetting('keep_alive', '5m');

  const res = await fetch(`${ollamaUrl}/api/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model, messages, stream: true,
      keep_alive: keepAlive,
      options: {
        temperature: 0.7,
        top_p: 0.9,
        num_predict: numPredict,
        num_ctx: numCtx,
        num_gpu: numGpuLayers,
        num_batch: numBatch,
        num_thread: numThreads
      }
    })
  });
  if (!res.ok) throw new Error(`Ollama error ${res.status}: ${await res.text()}`);

  // Lower Ollama runner priority (non-blocking â€” don't freeze the UI for 700ms)
  try {
    const p = cpSpawn('wmic', ['process', 'where', "name='ollama_llama_server.exe'", 'call', 'setpriority', 'below normal'], { shell: true, stdio: 'ignore' });
    p.on('error', () => {});
  } catch {}

  // Read stream â€” if no new token arrives for 30 seconds, consider it stuck
  // 5 min stall timeout for first call (model loading), 30s after first token
  const STALL_TIMEOUT_INITIAL = 300000;
  const STALL_TIMEOUT_ACTIVE = 30000;
  let fullContent = '';
  let lastTokenTime = Date.now();
  let done = false;

  const reader = res.body;
  const chunks = [];

  // Heartbeat â€” show waiting status until first token arrives
  let firstToken = false;
  const heartbeat = setInterval(() => {
    if (!firstToken && !done) {
      const secs = Math.round((Date.now() - lastTokenTime)/1000);
      broadcast('geniva-activity', `â³ Loading model... (${secs}s) â€” first response is slow, after that it's faster`);
    }
  }, 2000);

  return new Promise((resolve, reject) => {
    let buffer = '';
    let stallCheck = setInterval(() => {
      if (done) { clearInterval(stallCheck); return; }
      const timeout = firstToken ? STALL_TIMEOUT_ACTIVE : STALL_TIMEOUT_INITIAL;
      if (Date.now() - lastTokenTime > timeout) {
        clearInterval(stallCheck);
        clearInterval(heartbeat);
        done = true;
        // Model stalled â€” return whatever we have so far
        if (fullContent.trim()) {
          console.log('[callOllama] Model stalled after', fullContent.length, 'chars â€” returning partial');
          broadcast('geniva-activity', 'âš ï¸ Model stalled â€” using partial response');
          resolve({ message: { role: 'assistant', content: fullContent } });
        } else {
          reject(new Error('Model stopped responding â€” no tokens received for 30 seconds'));
        }
        try { reader.destroy(); } catch {}
      }
    }, 5000);

    reader.on('data', (chunk) => {
      lastTokenTime = Date.now();
      if (!firstToken) {
        firstToken = true;
        broadcast('geniva-activity', 'âš¡ Model responding â€” thinking...');
      }
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          // deepseek-r1 sends reasoning in 'thinking' field, answer in 'content'
          if (obj.message) {
            if (obj.message.thinking) {
              broadcast('geniva-stream-local', obj.message.thinking);
            }
            if (obj.message.content) {
              fullContent += obj.message.content;
              broadcast('geniva-stream-local', obj.message.content);
            }
          }
          if (obj.done) {
            done = true;
            clearInterval(stallCheck);
            clearInterval(heartbeat);
            broadcast('geniva-activity', `âœ… Generated ${fullContent.length} chars`);
            resolve({ message: { role: 'assistant', content: fullContent } });
          }
        } catch {}
      }
    });

    reader.on('end', () => {
      done = true;
      clearInterval(stallCheck);
      clearInterval(heartbeat);
      resolve({ message: { role: 'assistant', content: fullContent } });
    });

    reader.on('error', (err) => {
      done = true;
      clearInterval(stallCheck);
      clearInterval(heartbeat);
      reject(err);
    });
  });
}

// â”€â”€â”€ Brain: Geniva Engine Protocol (GEP) â€” OUR engine, no Ollama â”€â”€â”€
// Talks to geniva_server.py at geniva_engine_url. The engine returns STRUCTURED
// tool calls ({type:"tool_use",name,input}), so we no longer regex raw text.
// Returns { message:{content}, parsed:{tool,args}|{response}|null, stop_reason }.
async function callGeniva(messages) {
  const url = getSetting('geniva_engine_url', 'http://127.0.0.1:11500');
  const maxTokens = getSetting('num_predict', 1024);
  const temperature = getSetting('local_temperature', 0.3);

  const res = await fetch(`${url}/geniva/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages, max_tokens: maxTokens, temperature, stream: true, session: _genivaSession }),
    // Wire the Stop button into the actual request so it cancels generation,
    // not just the loop between steps.
    signal: _abortController ? _abortController.signal : undefined
  });
  if (!res.ok) throw new Error(`Geniva engine error ${res.status}: ${await res.text()}`);

  const STALL_TIMEOUT_INITIAL = 300000; // first call loads the model â€” be patient
  // Builds run best-of-N + JS/python verification on a 3B; legit silent gaps can
  // exceed 30s. 120s avoids killing a healthy-but-slow generation mid-stream.
  const STALL_TIMEOUT_ACTIVE = 120000;
  let fullContent = '', parsed = null, stopReason = null;
  let lastTokenTime = Date.now(), done = false, firstToken = false;
  const reader = res.body;

  const heartbeat = setInterval(() => {
    if (!firstToken && !done) {
      const secs = Math.round((Date.now() - lastTokenTime) / 1000);
      broadcast('geniva-activity', `â³ Loading model... (${secs}s) â€” first response is slow, then it's faster`);
    }
  }, 2000);

  return new Promise((resolve, reject) => {
    let buffer = '';
    const finish = () => { clearInterval(stallCheck); clearInterval(heartbeat); };
    const stallCheck = setInterval(() => {
      if (done) { clearInterval(stallCheck); return; }
      const timeout = firstToken ? STALL_TIMEOUT_ACTIVE : STALL_TIMEOUT_INITIAL;
      if (Date.now() - lastTokenTime > timeout) {
        finish(); done = true;
        if (fullContent.trim()) {
          broadcast('geniva-activity', 'âš ï¸ Model stalled â€” using partial response');
          resolve({ message: { content: fullContent }, parsed: parsed || { response: fullContent.trim() }, stop_reason: 'stall' });
        } else {
          reject(new Error('Geniva engine stopped responding â€” no tokens for 120s'));
        }
        try { reader.destroy(); } catch {}
      }
    }, 5000);

    reader.on('data', (chunk) => {
      lastTokenTime = Date.now();
      if (!firstToken) { firstToken = true; broadcast('geniva-activity', 'âš¡ Model responding...'); }
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.type === 'text_delta' && obj.text) {
            fullContent += obj.text;
            broadcast('geniva-stream-local', obj.text);
          } else if (obj.type === 'plan') {
            broadcast('geniva-activity', 'ðŸ§­ Plan: ' + (obj.steps || []).map(s => `[${s.domain}] ${s.task}`).join('  â†’  '));
            broadcast('geniva-plan', obj.steps || []);
          } else if (obj.type === 'stage') {
            broadcast('geniva-activity', obj.msg || ('ðŸ§  ' + (obj.name || 'thinking')));
            broadcast('geniva-stage', obj);
          } else if (obj.type === 'step_done') {
            broadcast('geniva-activity', `âœ“ step ${(obj.step ?? 0) + 1} done`);
          } else if (obj.type === 'done') {
            done = true; finish();
            stopReason = obj.stop_reason || 'end_turn';
            if (obj.tool_use) parsed = { tool: obj.tool_use.name, args: obj.tool_use.input || {} };
            else if (obj.response !== null && obj.response !== undefined) parsed = { response: obj.response };
            else parsed = null;
            broadcast('geniva-activity', `âœ… Done (${stopReason})`);
            resolve({ message: { content: obj.assistant_text || fullContent }, parsed, stop_reason: stopReason });
          }
        } catch {}
      }
    });
    reader.on('end', () => { if (!done) { done = true; finish(); resolve({ message: { content: fullContent }, parsed: parsed || (fullContent.trim() ? { response: fullContent.trim() } : null), stop_reason: stopReason || 'end_turn' }); } });
    reader.on('error', (err) => { done = true; finish(); reject(err); });
  });
}

// Health check for our engine (replaces the Ollama /api/tags ping).
async function checkGeniva() {
  try {
    const url = getSetting('geniva_engine_url', 'http://127.0.0.1:11500');
    const res = await fetch(`${url}/geniva/health`, { timeout: 3000 });
    if (res.ok) { const h = await res.json(); return { online: true, models: [{ name: h.model || 'geniva-code' }], engine: h }; }
  } catch {} return { online: false, models: [] };
}

// â”€â”€â”€ Engine lifecycle â€” kill the ECONNREFUSED startup race â”€â”€â”€
// The app used to POST /geniva/chat before geniva_server.py was listening, then
// give up after a single 2s retry. Now we health-check first and, if the engine
// is down, (re)start it via the vetted restart_engine.ps1 (which kills orphan
// llama-servers FIRST so VRAM doesn't leak) and wait until /health responds.
const RESTART_SCRIPT = 'C:\\Users\\amark\\Desktop\\geniva-mini\\scripts\\restart_engine.ps1';
let _engineStarting = null; // shared promise so concurrent callers never double-spawn

async function engineHealthy() {
  try {
    const url = getSetting('geniva_engine_url', 'http://127.0.0.1:11500');
    const res = await fetch(`${url}/geniva/health`, { timeout: 2500 });
    return res.ok;
  } catch { return false; }
}

async function waitForEngine(timeoutMs = 90000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await engineHealthy()) return true;
    await sleep(1500);
  }
  return false;
}

// If the engine is already healthy this is a no-op. Otherwise launch it once and
// wait for readiness; concurrent callers share the single start attempt.
async function ensureEngineRunning() {
  if (await engineHealthy()) return true;
  if (_engineStarting) return _engineStarting;
  _engineStarting = (async () => {
    try {
      broadcast('geniva-activity', 'ðŸ”Œ Starting Geniva engine...');
      if (fs.existsSync(RESTART_SCRIPT)) {
        const p = cpSpawn('powershell.exe',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', RESTART_SCRIPT],
          { detached: true, stdio: 'ignore', windowsHide: true });
        p.on('error', () => {});
        try { p.unref(); } catch {}
      } else {
        broadcast('geniva-activity', 'âš ï¸ restart_engine.ps1 not found â€” start the engine manually');
      }
      const ok = await waitForEngine(90000);
      broadcast('geniva-activity', ok ? 'âœ… Engine ready' : 'âš ï¸ Engine did not come up in time');
      return ok;
    } finally {
      _engineStarting = null;
    }
  })();
  return _engineStarting;
}

// â”€â”€â”€ Brain: Claude Code (stream-json) â”€â”€â”€
function callClaudeCodeStream(fullPrompt, callbacks, imagePaths) {
  return new Promise((resolve, reject) => {
    let buffer = '', stderr = '', finalResult = '';
    const args = [
      '--print', '--dangerously-skip-permissions',
      '--output-format', 'stream-json', '--verbose', '--include-partial-messages'
    ];
    if (imagePaths && imagePaths.length > 0) {
      for (const img of imagePaths) args.push('--image', img);
    }
    const proc = cpSpawn('claude', args, { shell: true, timeout: 180000 });
    proc.stdout.on('data', d => {
      buffer += d.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const evt = JSON.parse(line);
          if (evt.type === 'system' && evt.subtype === 'init' && callbacks.onInit) callbacks.onInit();
          if (evt.type === 'stream_event' && evt.event) {
            const se = evt.event;
            if (se.type === 'content_block_delta' && se.delta && se.delta.text && callbacks.onText) callbacks.onText(se.delta.text);
          }
          if (evt.type === 'result') finalResult = evt.result || '';
        } catch {}
      }
    });
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.on('close', code => {
      if (code !== 0 && !finalResult) reject(new Error(`Claude Code exited ${code}: ${stderr}`));
      else resolve(finalResult);
    });
    proc.on('error', reject);
    proc.stdin.write(fullPrompt);
    proc.stdin.end();
  });
}

// â”€â”€â”€ Brain: Claude API â”€â”€â”€
async function callClaudeAPI(messages) {
  const apiKey = getSetting('anthropic_api_key', '');
  if (!apiKey) throw new Error('Anthropic API key not set.');
  const model = getSetting('claude_api_model', 'claude-sonnet-4-6');
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: 4096, system: SYSTEM_PROMPT + buildLearningContext(_currentTaskMessage || ''), tools: toolDefsAnthropic, messages })
  });
  if (!res.ok) throw new Error(`Claude API error ${res.status}: ${await res.text()}`);
  return await res.json();
}

// â”€â”€â”€ Execute a tool (broadcasts to all windows) â”€â”€â”€
async function executeTool(name, args) {
  const icons = { read_file: 'ðŸ“', write_file: 'ðŸ“', list_files: 'ðŸ“', run_command: 'ðŸ“',
    comfyui_generate: 'ðŸŽ¨', comfyui_upload_image: 'ðŸŽ¨', analyze_image: 'ðŸ”',
    image_similarity: 'ðŸ”', save_memory: 'ðŸ§ ', get_memory: 'ðŸ§ ', list_memory: 'ðŸ§ ',
    web_search: 'ðŸ”', image_match_task: 'ðŸ”„' };
  const icon = icons[name] || 'ðŸ§ ';
  broadcast('geniva-activity', `${icon} ${name}(${JSON.stringify(args || {}).substring(0, 120)})`);
  broadcast('brain-fire-context', `${name} ${JSON.stringify(args || {}).substring(0, 200)}`);
  let result;
  try {
    result = toolImpls[name] ? await toolImpls[name](args || {}) : `Unknown tool: ${name}`;
    // ComfyUI auto-retry on error
    if (name.startsWith('comfyui_') && typeof result === 'string' && (result.includes('Error') || result.includes('offline'))) {
      for (let retry = 1; retry <= 5; retry++) {
        if (_abortController && _abortController.signal.aborted) break;
        broadcast('geniva-activity', `ðŸ”„ ComfyUI retry ${retry}/5 â€” waiting 3s...`);
        await sleep(3000);
        try { result = await toolImpls[name](args || {}); } catch (e2) { result = `Tool error: ${e2.message}`; }
        if (!result.includes('Error') && !result.includes('offline')) break;
      }
    }
  } catch (e) {
    result = `Tool error: ${e.message}`;
    broadcast('geniva-activity', `âŒ ${name}: ${e.message}`);
  }
  const resultStr = typeof result === 'string' ? result : JSON.stringify(result);
  // A command can "succeed" as a tool call yet have actually FAILED at the shell
  // (python traceback, can't open file, not recognized...). The old code only caught
  // thrown exceptions, so these failures were banked as successes â€” which is how she
  // ended up saying "Opened snake.py" on a launch that errored. Detect real failure.
  // Strong shell/python failure signatures, matched ANYWHERE in the output (these
  // usually appear mid-line, e.g. "python: can't open file 'snake.py'"). Kept specific
  // so benign output that merely mentions "error" isn't falsely flagged as a failure.
  const cmdFailed = name === 'run_command' &&
    /(Traceback \(most recent|SyntaxError|NameError|TypeError|ImportError|ModuleNotFoundError|IndentationError|can'?t open file|No such file|is not recognized|cannot find the (?:path|file)|Command failed|errno \d|exit code [1-9]|Unhandled exception|\berror:)/i.test(resultStr);
  const stepOk = !resultStr.startsWith('Tool error') && !cmdFailed;
  if (cmdFailed) broadcast('geniva-activity', `âŒ ${name} actually failed: ${resultStr.split('\n').find(l => l.trim()) || ''}`.slice(0, 160));
  else broadcast('geniva-activity', `âœ… ${name} done`);
  // Track step for learning (now records the result + the HONEST success flag)
  _currentTaskSteps.push({ tool: name, args: args, success: stepOk, result: resultStr.slice(0, 400) });
  // Save to work log â€” remember file paths and outputs
  if (name === 'write_file' && args.path) {
    _addWorkLog('created_file', args.path);
  }
  if (name === 'comfyui_generate' && resultStr.includes('images')) {
    _addWorkLog('generated_image', resultStr.substring(0, 200));
  }
  if (name === 'run_command' && args.command) {
    _addWorkLog('ran_command', args.command.substring(0, 100) + ' â†’ ' + resultStr.substring(0, 100));
  }
  return resultStr;
}

// â”€â”€â”€ Chat history (shared between fairy + panel) â”€â”€â”€
// Chat history lives in MEMORY only during a session. We deliberately DON'T load any
// prior session's history on startup â€” that caused old conversations to come back when
// the user relaunched. Fresh launch = fresh chat. Tool calls + text are still tracked
// together in-session so the panel can rebuild a full conversation if it reloads
// (Ctrl+R during the same session), but a real restart wipes everything.
let _chatHistory = [];
let _activityHistory = [];
function _scheduleChatSave() { /* no-op: in-memory only by user preference */ }

function addChat(role, text, imagePath) {
  const entry = { role, text, time: Date.now() };
  if (imagePath) entry.imagePath = imagePath;
  _chatHistory.push(entry);
  if (_chatHistory.length > 500) _chatHistory = _chatHistory.slice(-500);
  _scheduleChatSave();
}

function addToolToHistory(phase, name, args, result) {
  // Record a tool call in the same chronological stream as text messages so the panel
  // can rebuild full history (text + code/bash) after reload or full restart.
  const entry = { role: 'tool', phase, name, time: Date.now() };
  if (phase === 'call') entry.args = args || {};
  else if (phase === 'result') entry.result = String(result == null ? '' : result).slice(0, 50000);
  _chatHistory.push(entry);
  if (_chatHistory.length > 500) _chatHistory = _chatHistory.slice(-500);
  _scheduleChatSave();
}

function addActivity(text) {
  const entry = { text, time: Date.now() };
  _activityHistory.push(entry);
  if (_activityHistory.length > 100) _activityHistory = _activityHistory.slice(-100);
}

// Clean ALL JSON from chat display
function cleanChat(text) {
  // Only unwrap if the ENTIRE message is a JSON wrapper from the model â€” never run regex
  // strips on free-form text. Old version would chew through code samples that happened
  // to contain {"tool":...} or {"response":...} inside backticks, deleting the user's code.
  if (!text || typeof text !== 'string') return '';
  const t = String(text).trim();
  if (t.startsWith('{') && t.endsWith('}')) {
    try {
      const o = JSON.parse(t);
      if (typeof o.response === 'string') return o.response;
      if (o.tool) return ''; // pure tool call wrapper â€” nothing to show in chat
    } catch {
      // not real JSON, fall through and return as-is
    }
  }
  return t;
}

function broadcast(channel, ...args) {
  if (channel === 'geniva-reply') {
    const cleaned = cleanChat(args[0]);
    if (!cleaned) return; // Skip empty/JSON-only messages
    addChat('geniva', cleaned);
    _sendToWindows(channel, cleaned);
    return;
  }
  if (channel === 'geniva-activity') addActivity(args[0]);
  _sendToWindows(channel, ...args);
}

// â”€â”€â”€ Work log â€” remembers what files/images she created â”€â”€â”€
const WORKLOG_PATH = path.join(__dirname, 'worklog.json');
const BRAIN_VAULT_PATH = path.join(HOME_DIR, 'Documents', 'BrainVault');

function loadWorkLog() {
  try { if (fs.existsSync(WORKLOG_PATH)) return JSON.parse(fs.readFileSync(WORKLOG_PATH, 'utf-8')); } catch {}
  return [];
}
function _addWorkLog(type, detail) {
  const log = loadWorkLog();
  log.push({ type, detail, date: new Date().toISOString() });
  if (log.length > 100) log.splice(0, log.length - 100);
  fs.writeFileSync(WORKLOG_PATH, JSON.stringify(log, null, 2), 'utf-8');
}

// â”€â”€â”€ Brain Vault Auto-Journal â”€â”€â”€
// Writes task summaries to Obsidian after each completed Geniva task.
// Daily journal file: Sessions/YYYY-MM-DD Geniva Journal.md
// Also updates Decisions Log for errors/learnings.

function _brainVaultJournal(userMessage, reply, tools, success, errorMsg) {
  try {
    const now = new Date();
    // Use local time for date (not UTC) so journal files match the user's day
    const dateStr = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
    const timeStr = `${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`;
    const journalDir = path.join(BRAIN_VAULT_PATH, 'Sessions');
    const journalFile = path.join(journalDir, `${dateStr} Geniva Journal.md`);

    // Create journal file with header if it doesn't exist
    if (!fs.existsSync(journalFile)) {
      const header = `# ${dateStr}: Geniva Activity Journal\n**Auto-generated** by Geniva's Brain Vault integration.\n\n---\n\n`;
      fs.writeFileSync(journalFile, header, 'utf-8');
    }

    // Build the entry
    const toolList = tools && tools.length > 0 ? tools.join(', ') : 'none';
    const status = success ? 'OK' : 'FAILED';
    const replySnippet = reply ? reply.substring(0, 200).replace(/\n/g, ' ') : '(no reply)';

    let entry = `### ${timeStr} â€” ${status}\n`;
    entry += `**Asked:** ${userMessage.substring(0, 300)}\n`;
    if (tools && tools.length > 0) entry += `**Tools:** ${toolList}\n`;
    entry += `**Result:** ${replySnippet}`;
    if (replySnippet.length < (reply || '').length) entry += '...';
    entry += '\n';
    if (!success && errorMsg) entry += `**Error:** ${errorMsg.substring(0, 200)}\n`;
    entry += '\n---\n\n';

    fs.appendFileSync(journalFile, entry, 'utf-8');

    // If a ComfyUI image was generated, log extra detail
    if (tools && tools.some(t => t === 'comfyui_generate') && reply && reply.includes('saved to')) {
      const imgMatch = reply.match(/saved to:\s*(.+?)(?:\s|$)/);
      if (imgMatch) {
        const imgNote = `> Image saved: \`${imgMatch[1]}\`\n\n`;
        // Insert before the last ---
        const content = fs.readFileSync(journalFile, 'utf-8');
        const lastDash = content.lastIndexOf('---');
        if (lastDash > 0) {
          const updated = content.substring(0, lastDash) + imgNote + content.substring(lastDash);
          fs.writeFileSync(journalFile, updated, 'utf-8');
        }
      }
    }

    // Log errors to Decisions Log as lessons learned
    if (!success && errorMsg && errorMsg.length > 10) {
      _brainVaultLogDecision(dateStr, userMessage, errorMsg);
    }
  } catch (e) {
    console.log('[BrainVault] Journal write failed:', e.message);
  }
}

function _brainVaultLogDecision(dateStr, task, errorMsg) {
  try {
    const decisionsFile = path.join(BRAIN_VAULT_PATH, 'Decisions Log.md');
    if (!fs.existsSync(decisionsFile)) return;

    // Only log unique errors â€” don't spam the decisions log
    const content = fs.readFileSync(decisionsFile, 'utf-8');
    const errorKey = errorMsg.substring(0, 60);
    if (content.includes(errorKey)) return; // Already logged

    const entry = `\n## ${dateStr}: Geniva Error â€” ${task.substring(0, 80)}\n` +
      `**What happened:** ${errorMsg.substring(0, 300)}\n` +
      `**Context:** Auto-logged by Geniva after task failure.\n\n`;

    // Insert before ## Tags line
    const tagsIdx = content.indexOf('## Tags');
    if (tagsIdx > 0) {
      const updated = content.substring(0, tagsIdx) + entry + content.substring(tagsIdx);
      fs.writeFileSync(decisionsFile, updated, 'utf-8');
    }
  } catch (e) {
    console.log('[BrainVault] Decision log write failed:', e.message);
  }
}
function buildWorkLogContext() {
  const log = loadWorkLog();
  if (log.length === 0) return '';
  const recent = log.slice(-15);
  let ctx = '\n\nRECENT WORK (files and images you created):';
  for (const entry of recent) {
    const date = new Date(entry.date).toLocaleDateString();
    ctx += `\n- [${date}] ${entry.type}: ${entry.detail.substring(0, 150)}`;
  }
  return ctx;
}

// â”€â”€â”€ Persistent conversations (survive across tasks in same session) â”€â”€â”€
let _localSessionMessages = null;
// Per-task id so the engine's planner can track a multi-step plan across tool round-trips.
// New id per user task (one plan per task); reused for every callGeniva within that task.
let _genivaSession = null;
// Transcript log â€” every exchange written to a file so her real sessions can be reviewed/debugged.
const TRANSCRIPT = 'C:\\Users\\amark\\Desktop\\ClaudeProjects\\Geniva\\geniva-mini\\out\\geniva-transcript.log';
function logTranscript(role, text){
  try { fs.appendFileSync(TRANSCRIPT, `[${new Date().toLocaleTimeString()}] ${role}: ${String(text==null?'':text).replace(/\s+/g,' ').slice(0,700)}\n`); } catch {}
}
let _apiSessionHistory = []; // Claude API conversation history

// â”€â”€â”€ Task tracking for active learning â”€â”€â”€
let _currentTaskSteps = [];
let _currentTaskMessage = '';

// â”€â”€â”€ Main agent dispatcher with auto-fallback â”€â”€â”€
async function genivaThink(userMessage, imagePath) {
  _abortController = new AbortController();
  _deterministicReply = false;
  _currentTaskSteps = [];
  _currentTaskMessage = userMessage;
  broadcast('geniva-thinking', true);
  broadcast('brain-fire-context', userMessage);
  // If this message is a complaint/redo, the PREVIOUS task didn't really succeed.
  if (userSeemsDissatisfied(userMessage)) markLastTaskFailed(userMessage);
  let success = true;
  let errorMsg = null;
  let usedFallback = false;

  try {
    if (_brain === 'local') await agentLoopLocal(userMessage, imagePath);
    else if (_brain === 'claude-code') await agentLoopClaudeCode(userMessage, imagePath);
    else if (_brain === 'claude-api') await agentLoopClaudeAPI(userMessage, imagePath);
  } catch (e) {
    // â”€â”€â”€ Auto-fallback: if local brain fails, try Claude API â”€â”€â”€
    if (_brain === 'local' && getSetting('anthropic_api_key', '')) {
      broadcast('geniva-activity', `âš ï¸ Local model failed: ${e.message}`);
      broadcast('geniva-activity', 'ðŸ”„ Auto-falling back to Claude API...');
      try {
        _abortController = new AbortController(); // reset abort
        await agentLoopClaudeAPI(userMessage, imagePath);
        usedFallback = true;
        broadcast('geniva-activity', 'âœ… Completed via Claude API fallback');
      } catch (e2) {
        success = false;
        errorMsg = `Local failed: ${e.message}. API fallback also failed: ${e2.message}`;
        broadcast('geniva-reply', `Both local model and Claude API failed. Local error: ${e.message}. API error: ${e2.message}`);
      }
    } else if (_brain === 'claude-api' || _brain === 'claude-code') {
      // Try the other Claude option
      const alt = _brain === 'claude-api' ? 'claude-code' : 'claude-api';
      const canFallback = alt === 'claude-api' ? getSetting('anthropic_api_key', '') : true;
      if (canFallback) {
        broadcast('geniva-activity', `âš ï¸ ${_brain} failed: ${e.message}`);
        broadcast('geniva-activity', `ðŸ”„ Trying ${alt}...`);
        try {
          _abortController = new AbortController();
          if (alt === 'claude-api') await agentLoopClaudeAPI(userMessage, imagePath);
          else await agentLoopClaudeCode(userMessage, imagePath);
          usedFallback = true;
        } catch (e2) {
          success = false;
          errorMsg = e2.message;
          broadcast('geniva-reply', `Error: ${e.message}. Fallback also failed: ${e2.message}`);
        }
      } else {
        success = false;
        errorMsg = e.message;
        broadcast('geniva-reply', `Error: ${e.message}`);
      }
    } else {
      success = false;
      errorMsg = e.message;
      broadcast('geniva-reply', `Error: ${e.message}`);
    }
  }

  // â”€â”€â”€ Honesty guard: don't claim success when the tools actually failed â”€â”€â”€
  // Deterministic check of the final reply against what really happened this task.
  if (success) {
    const correction = verifyTaskHonesty(_currentTaskMessage);
    if (correction) { broadcast('geniva-reply', correction); success = false; }
  }

  // â”€â”€â”€ Trash tracking: remember which artifacts came out BROKEN â”€â”€â”€
  // When the task's final word was an honest failure ("NOT fully working yet", the
  // honesty-guard correction, a hard error), flag the files written this task as
  // status:'broken' in the worklog. That's what lets her KNOW what her trash is —
  // so cleanup, open-it, and "what did we build" can treat drafts differently.
  try {
    const lastGeniva = _chatHistory.filter(c => c.role === 'geniva').slice(-1)[0];
    const finalText = (lastGeniva && lastGeniva.text) || '';
    const wasFailure = !success ||
      /NOT fully working|didn'?t work|not going to pretend|keep fixing it|it fails with/i.test(finalText);
    if (wasFailure) {
      const written = _currentTaskSteps.filter(s => s.tool === 'write_file' && s.args && s.args.path);
      if (written.length) {
        const log = loadWorkLog();
        for (const wstep of written) {
          for (let i = log.length - 1; i >= 0; i--) {
            if (log[i].type === 'created_file' && log[i].detail === wstep.args.path && !log[i].status) {
              log[i].status = 'broken';
              break;
            }
          }
        }
        fs.writeFileSync(WORKLOG_PATH, JSON.stringify(log, null, 2), 'utf-8');
      }
    }
  } catch {}

  // Active learning â€” learn from this task
  learnFromTask(_currentTaskMessage, _currentTaskSteps, success, errorMsg);
  const lastReply = _chatHistory.filter(c => c.role === 'geniva').slice(-1)[0];
  const toolsUsed = _currentTaskSteps.map(s => s.tool);
  addToHistory(_currentTaskMessage, lastReply ? lastReply.text : errorMsg, toolsUsed, success);

  // Auto-journal to Brain Vault (Obsidian)
  _brainVaultJournal(_currentTaskMessage, lastReply ? lastReply.text : errorMsg, toolsUsed, success, errorMsg);

  _abortController = null;
  broadcast('geniva-thinking', false);
  broadcast('geniva-done', true);
  broadcast('memory-update', loadMemory());
  if (usedFallback) {
    broadcast('geniva-activity', `â„¹ï¸ Used fallback brain for this task`);
  }
}

// â”€â”€â”€ Parse JSON from local model response (robust) â”€â”€â”€
// [removed] parseLocalResponse() — dead since the GEP migration; the engine now
// returns structured tool calls, so raw-text JSON extraction is no longer used.

// â”€â”€â”€ Local loop â€” persistent session, runs until done or stopped â”€â”€â”€
const MAX_LOCAL_ITERATIONS = 25;
const LOCAL_CONTEXT_BUDGET = 6000; // token budget for context (conservative for small models)

async function agentLoopLocal(userMessage, imagePath) {
  // ONE engine session per CONVERSATION â€” not per message. Regenerating this every task
  // wiped the ENGINE's session memory (last build, "it" target for edits/opens, recap),
  // which is why follow-ups like "open it" / "make it blue" forgot what was just built
  // (verified: "open it" ran the hello.py from the prompt EXAMPLE instead of snake.py).
  if (!_genivaSession || !_localSessionMessages) {
    _genivaSession = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }
  // Conversation RESET â€” lets the user unstick her if she's looping on an old task.
  if (/^\s*(clear|reset|new chat|new conversation|start over|fresh start|forget (that|it))\s*[.!]?\s*$/i.test(userMessage || '')) {
    _localSessionMessages = null;
    _genivaSession = null; // next message starts a fresh engine session too
    broadcast('geniva-reply', 'Fresh start â€” what would you like to do?');
    broadcast('geniva-thinking', false);
    logTranscript('--- USER cleared the conversation ---', '');
    return;
  }
  logTranscript('USER', userMessage);
  // Reuse session messages so she remembers previous tasks
  if (!_localSessionMessages) {
    _localSessionMessages = [{ role: 'system', content: localSystemPrompt() }];
  } else {
    // Refresh system prompt with latest memory/learning each task
    _localSessionMessages[0] = { role: 'system', content: localSystemPrompt() };
  }

  // â”€â”€â”€ FAIRY RECOVERY GUARD (deterministic) â”€â”€â”€
  // If a multi-monitor drag glitch ever hides her again, the user can just SAY so —
  // snap her back to the primary screen, visible, and confirm.
  if (/\b(can'?t see you|cant see you|where (are|did) you( go)?|you disappeared|you('| a)?re invisible|come back|show yourself|reset (your )?position)\b/i.test(userMessage || '')) {
    let reply;
    try {
      const a = screen.getPrimaryDisplay().workArea;
      if (fairyWin && !fairyWin.isDestroyed()) {
        fairyWin.setBounds({ x: a.x + a.width - 440, y: a.y + a.height - 580, width: 420, height: 560 });
        fairyWin.show();
        const mem = loadMemory(); mem.last_position = { x: a.x + a.width - 440, y: a.y + a.height - 580 }; saveMemoryFile(mem);
        reply = `I'm here! Popped back to the bottom-right of your main screen. The invisible-drag glitch is fixed now, but if it ever happens again just say "come back".`;
      } else {
        reply = `My window seems to be gone entirely â€” restart the app and I'll come back.`;
      }
    } catch (e) {
      reply = `Tried to reset my position but hit: ${e.message}`;
    }
    _localSessionMessages.push({ role: 'user', content: userMessage });
    _localSessionMessages.push({ role: 'assistant', content: JSON.stringify({ response: reply }) });
    _deterministicReply = true;
    broadcast('geniva-reply', reply);
    logTranscript('GENIVA', reply);
    return;
  }

  // â”€â”€â”€ CLEANUP GUARD (deterministic) â”€â”€â”€
  // "clean up your trash / mess / broken files" = delete every artifact she flagged
  // status:'broken', but ONLY inside geniva-projects (her own build folder — never
  // anything else on the machine). Reports exactly what was removed.
  if (/\b(clean|clear|delete|remove)\b.{0,25}\b(trash|mess(es)?|junk|broken|failed|drafts?)\b/i.test(userMessage || '')) {
    const log = loadWorkLog();
    const removed = [];
    for (const e of log) {
      if (e.type === 'created_file' && e.status === 'broken' &&
          /geniva-projects/i.test(e.detail) && fs.existsSync(e.detail)) {
        try {
          fs.unlinkSync(e.detail);
          // remove the folder too if it's now empty
          const dir = path.dirname(e.detail);
          if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
          e.status = 'cleaned';
          removed.push(path.basename(e.detail));
        } catch {}
      }
    }
    fs.writeFileSync(WORKLOG_PATH, JSON.stringify(log, null, 2), 'utf-8');
    const reply = removed.length
      ? `Cleaned up my mess â€” deleted ${removed.length} broken file${removed.length > 1 ? 's' : ''}: ${[...new Set(removed)].join(', ')}. The good builds are untouched.`
      : `No broken files on record â€” my workspace is clean.`;
    _localSessionMessages.push({ role: 'user', content: userMessage });
    _localSessionMessages.push({ role: 'assistant', content: JSON.stringify({ response: reply }) });
    _deterministicReply = true;
    broadcast('geniva-reply', reply);
    logTranscript('GENIVA', reply);
    return;
  }

  // â”€â”€â”€ OPEN-IT GUARD (deterministic) â”€â”€â”€
  // "open it / run it / play the mario game" = launch HER ACTUAL BUILD from the worklog.
  // The model guessed paths from prompt examples when left alone (verified live twice:
  // hello.py, then a GameBoy song file for "open the mario game"). The app KNOWS what
  // it created â€” match by name when one is given, newest non-broken build otherwise.
  const _openM = (userMessage || '').match(/^\s*(?:can you |could you |please )?(?:open|launch|run|start|play|show me|bring up|pull up|let me see)\s+(?:up )?(.{0,60})$/i);
  // "show me the CODE/source" means display, not launch — leave that to the engine
  if (_openM && !/\b(code|source|contents?|inside|what'?s in)\b/i.test(userMessage || '')) {
    const targetWords = _openM[1].toLowerCase()
      .replace(/\bso i can\b.*$/, ' ')   // "...so i can see/play/watch it" = trailing intent, not a name
      .replace(/\b(it|that|this|the|a|my|your|for me|you made( for me)?|game|app|file|program|one|please|again|now)\b/g, ' ')
      .replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 2);
    // catalog aliases: what users CALL games vs what the files are named
    const ALIASES = { mario: 'platformer', sonic: 'platformer', sidescroller: 'platformer',
                      brick: 'breakout', arkanoid: 'breakout', invaders: 'space_invaders' };
    const wanted = targetWords.map(w => ALIASES[w] || w);
    const candidates = loadWorkLog().filter(e => e.type === 'created_file' && e.status !== 'broken' && e.status !== 'cleaned' && fs.existsSync(e.detail));
    let created = null;
    if (wanted.length) {
      // newest build whose path mentions any wanted word
      created = candidates.slice().reverse().find(e => {
        const p = e.detail.toLowerCase();
        return wanted.some(w => p.includes(w));
      }) || null;
    } else {
      created = candidates.slice(-1)[0] || null; // bare "open it" -> newest build
    }
    if (created) {
      const file = created.detail;
      const base = path.basename(file);
      broadcast('geniva-activity', `ðŸš€ Opening ${base}...`);
      const cmd = file.toLowerCase().endsWith('.py') ? `python "${file}"` : `start "" "${file}"`;
      const result = await executeTool('run_command', { command: cmd });
      const lastStep = _currentTaskSteps[_currentTaskSteps.length - 1];
      const failed = lastStep && lastStep.success === false;
      if (failed) {
        // She now KNOWS this artifact is broken â€” flag it so open-it/built-today skip it
        // and "clean up your trash" can remove it.
        try {
          const log = loadWorkLog();
          for (let i = log.length - 1; i >= 0; i--) {
            if (log[i].type === 'created_file' && log[i].detail === file) { log[i].status = 'broken'; break; }
          }
          fs.writeFileSync(WORKLOG_PATH, JSON.stringify(log, null, 2), 'utf-8');
        } catch {}
      }
      const reply = failed
        ? `I tried to open ${base} but it crashed: ${String(result).split('\n').find(l => l.trim()) || 'unknown error'}. I've marked it as broken â€” want me to fix it?`
        : `Opened ${base} for you â€” it should be on your screen now.`;
      _localSessionMessages.push({ role: 'user', content: userMessage });
      _localSessionMessages.push({ role: 'assistant', content: JSON.stringify({ response: reply }) });
      _deterministicReply = true;
      broadcast('geniva-reply', reply);
      logTranscript('GENIVA', reply);
      return;
    }
  }

  // â”€â”€â”€ WHAT-DID-WE-BUILD GUARD (deterministic) â”€â”€â”€
  // "what have we built today / list everything we made" = answer from the WORKLOG,
  // the honest ground truth. The 3B either fabricated ("ComfyUI LSTM snake AI") or
  // denied everything ("we haven't built anything yet" right after three builds).
  if (/\b(what|list).{0,30}\b(built|build|made|created|worked on)\b.{0,30}\b(today|so far|together|everything)\b/i.test(userMessage || '')) {
    const today = new Date().toISOString().slice(0, 10);
    const items = loadWorkLog().filter(e => e.type === 'created_file' && e.date && e.date.startsWith(today)
      && e.status !== 'broken' && e.status !== 'cleaned' // drafts aren't deliverables
      && (() => { try { return fs.existsSync(e.detail); } catch { return false; } })()); // skip ghost entries (pre-sanitizer mangled paths)
    const names = [...new Set(items.map(e => path.basename(e.detail)))];
    const reply = names.length
      ? `Here's what we built today: ${names.join(', ')}. Want me to open any of them?`
      : `Nothing's been built yet today â€” the worklog is empty for ${today}. Want to start something?`;
    _localSessionMessages.push({ role: 'user', content: userMessage });
    _localSessionMessages.push({ role: 'assistant', content: JSON.stringify({ response: reply }) });
    _deterministicReply = true;
    broadcast('geniva-reply', reply);
    logTranscript('GENIVA', reply);
    return;
  }

  // â”€â”€â”€ Repeated-question detector â”€â”€â”€
  // A 3B answers the same question with the same canned reply and never notices the
  // repeat (verified live: "whats your favorite color" twice -> identical dump). If
  // this message is (nearly) identical to a recent user message, say so explicitly.
  const _norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
  const _prevUsers = _localSessionMessages.filter(m => m.role === 'user' && typeof m.content === 'string' && !m.content.startsWith('Tool "') && !m.content.startsWith('[SYSTEM]')).slice(-6);
  // A repeated QUESTION deserves "you just asked that" — a repeated ACTION REQUEST means
  // "do it again" and must execute (verified: re-asking for a build produced a chat reply
  // referencing the old artifact instead of rebuilding).
  const _isAction = /\b(make|build|create|write|open|launch|run|start|play|generate|fix|add|remove|delete|install|download|save)\b/i.test(userMessage || '');
  const _isRepeat = !_isAction && _norm(userMessage).length > 5 && _prevUsers.some(m => _norm(m.content) === _norm(userMessage));

  if (imagePath) {
    const base64 = fs.readFileSync(imagePath).toString('base64');
    _localSessionMessages.push({ role: 'user', content: userMessage, images: [base64] });
  } else {
    _localSessionMessages.push({ role: 'user', content: userMessage });
  }
  if (_isRepeat) {
    _localSessionMessages.push({ role: 'user', content: '[SYSTEM] The user just asked this SAME question moments ago and you already answered it. Do NOT paste the same answer again â€” acknowledge the repeat in a friendly way ("you just asked me that!") and give a one-line answer or ask if they want more detail.' });
  }

  // Smart context trimming â€” token-aware instead of naive message count
  _localSessionMessages = trimMessages(_localSessionMessages, LOCAL_CONTEXT_BUDGET);

  // â”€â”€â”€ Make sure the engine is actually up before the first send â”€â”€â”€
  // (Prevents the cold-start ECONNREFUSED the user kept hitting.)
  if (!(await engineHealthy())) {
    broadcast('geniva-activity', 'â³ Waiting for the engine...');
    await ensureEngineRunning();
  }

  // â”€â”€â”€ Stuck detection state â”€â”€â”€
  const recentToolCalls = []; // track last 6 tool calls for oscillation detection
  let iterations = 0;
  let consecutiveErrors = 0;
  let repairAttempts = 0;     // act->verify->fix cycle counter (cap 3 per task)

  while (iterations < MAX_LOCAL_ITERATIONS) {
    iterations++;
    if (_abortController && _abortController.signal.aborted) { broadcast('geniva-reply', 'Task stopped.'); break; }

    // (Removed the Ollama-era inter-step throttle. The engine self-manages its
    // own VRAM/speed via vram_guard now, so app-side delays + the stale
    // "CPU-only mode" message just slowed things down and confused.)

    broadcast('geniva-activity', `ðŸ§  Thinking... (step ${iterations})`);

    let resp;
    try {
      resp = await callGeniva(_localSessionMessages);
      consecutiveErrors = 0;
    } catch (e) {
      if (e.name === 'AbortError') throw e; // never retry a user Stop
      consecutiveErrors++;
      // A connection error means the engine died or never came up â€” (re)start it
      // and allow more attempts than a generic error before giving up.
      const isConn = /ECONNREFUSED|ECONNRESET|socket hang up|fetch failed|ENOTFOUND/i.test(e.message || '');
      const maxTries = isConn ? 4 : 2;
      if (consecutiveErrors >= maxTries) {
        // Will trigger fallback in genivaThink if applicable
        throw e;
      }
      if (isConn) { await ensureEngineRunning(); continue; }
      broadcast('geniva-activity', `âš ï¸ Model error, retrying... (${e.message})`);
      await sleep(2000);
      continue;
    }

    const raw = (resp.message && resp.message.content) || '';
    const parsed = resp.parsed;  // GEP: engine already gave us structured {tool,args} or {response}
    // Don't bail on empty `raw` if the engine already gave us structured output (tool/response).
    // The build pipeline emits done with empty assistant_text but a real tool_use â€” we MUST
    // run that tool, not give up.
    if (!raw.trim() && !parsed) { broadcast('geniva-reply', 'No response from local model.'); break; }

    // TOOL CALL â€” execute with smart stuck detection
    if (parsed && parsed.tool) {
      // â”€â”€â”€ WRONG-TARGET (example-parrot) BLOCKER â”€â”€â”€
      // When unsure, the 3B copies literal paths from prompt EXAMPLES (verified live:
      // hello.py, then GameBoy geniva-song.json for "the mario game" â€” twice). These
      // "succeed" so no repair fires â€” wrong targets are invisible to success checks.
      // Block example paths unless the user's request is actually about them.
      const _argStr = JSON.stringify(parsed.args || {});
      const _songParrot = /geniva-song|GameBoy-Tracker/i.test(_argStr) && !/\b(song|music|tune|track|beat|tracker|gameboy)\b/i.test(_currentTaskMessage || '');
      const _helloParrot = /hello\.py/i.test(_argStr) && !/\bhello\b/i.test(_currentTaskMessage || '');
      if (_songParrot || _helloParrot) {
        broadcast('geniva-activity', 'âš ï¸ Blocked a wrong-target tool call (example path, unrelated to the request)');
        _localSessionMessages.push({ role: 'assistant', content: raw });
        _localSessionMessages.push({ role: 'user', content: `[SYSTEM] WRONG TARGET â€” that path is from an EXAMPLE in your instructions and has nothing to do with the user's request ("${(_currentTaskMessage || '').slice(0, 120)}"). Use the files you actually built this session (see the conversation above), or if you don't know which file the user means, ASK with {"response":"..."}. Never touch GameBoy-Tracker or hello.py unless explicitly asked.` });
        continue;
      }
      const callSig = `${parsed.tool}:${JSON.stringify(parsed.args || {})}`;

      // â”€â”€â”€ Oscillation & repeat detection â”€â”€â”€
      recentToolCalls.push(callSig);
      if (recentToolCalls.length > 6) recentToolCalls.shift();

      // Check exact repeat (same tool+args 3x IN A ROW). Must be consecutive: re-running
      // the same command after a write_file fix is the REPAIR LOOP working, not being stuck.
      const last3 = recentToolCalls.slice(-3);
      if (last3.length === 3 && last3.every(c => c === callSig)) {
        broadcast('geniva-activity', 'âš ï¸ Stuck â€” same tool called 3 times with same args');
        _localSessionMessages.push({ role: 'user', content: '[SYSTEM] You are repeating the same tool call. Stop and give the user your best answer with {"response": "..."}' });
        continue;
      }

      // Check Aâ†’Bâ†’A oscillation pattern
      if (recentToolCalls.length >= 4) {
        const last4 = recentToolCalls.slice(-4);
        if (last4[0] === last4[2] && last4[1] === last4[3]) {
          broadcast('geniva-activity', 'âš ï¸ Stuck â€” oscillating between two tools');
          _localSessionMessages.push({ role: 'user', content: '[SYSTEM] You are going back and forth between tools. This approach is not working. Try a different strategy or give the user your best answer with {"response": "..."}' });
          continue;
        }
      }

      if (toolImpls[parsed.tool]) {
        broadcast('geniva-activity', `ðŸ”§ Using ${parsed.tool}...`);
        // rich tool feed for the panel â€” show WHAT she's doing (Claude-Code style)
        broadcast('geniva-tool', { phase: 'call', name: parsed.tool, args: parsed.args || {} });
        addToolToHistory('call', parsed.tool, parsed.args || {});  // PERSIST tool calls
        _localSessionMessages.push({ role: 'assistant', content: raw });
        const result = await executeTool(parsed.tool, parsed.args || {});
        broadcast('geniva-tool', { phase: 'result', name: parsed.tool, result: String(result == null ? '' : result) });
        addToolToHistory('result', parsed.tool, null, result);    // PERSIST tool results
        logTranscript('TOOL', `${parsed.tool}(${JSON.stringify(parsed.args || {}).slice(0, 140)}) -> ${String(result).slice(0, 200)}`);
        // Truncate very long results HARD in the kept history â€” the user already saw the full output; history
        // only needs a short reference. Large listings/code used to bloat context and slow later turns (lag).
        const truncResult = result.length > 700 ? result.substring(0, 700) + '\n... (' + result.length + ' chars; shown to user)' : result;
        // â”€â”€â”€ Act -> verify -> FIX: if the step really failed (executeTool's honest
        // detector), order a repair instead of hoping the model notices.
        const lastStep = _currentTaskSteps[_currentTaskSteps.length - 1];
        const stepFailed = !!(lastStep && lastStep.success === false);
        if (stepFailed) {
          repairAttempts++;
          broadcast('geniva-activity', repairAttempts <= 3
            ? `ðŸ” Repair loop: attempt ${repairAttempts}/3`
            : `â¹ï¸ Repair attempts exhausted â€” reporting honestly`);
        }
        _localSessionMessages.push({ role: 'user', content: buildToolFollowup(parsed.tool, truncResult, stepFailed, repairAttempts) });
        // Re-trim context after adding new messages
        _localSessionMessages = trimMessages(_localSessionMessages, LOCAL_CONTEXT_BUDGET);
        continue;
      } else {
        broadcast('geniva-activity', `âŒ Unknown tool: ${parsed.tool}`);
        _localSessionMessages.push({ role: 'assistant', content: raw });
        _localSessionMessages.push({ role: 'user', content: `Tool "${parsed.tool}" does not exist. Available tools: ${Object.keys(toolImpls).join(', ')}. Pick the correct tool.` });
        continue;
      }
    }

    // RESPONSE â€” check if it's code that should be executed
    if (parsed && parsed.response !== undefined) {
      const respText = String(parsed.response);
      // Only auto-run a response that IS raw code â€” NOT one that's PRESENTING code (showing a file's
      // contents). Without this, "show me chess.py" returned the code and the app executed it as a temp
      // script instead of displaying it.
      const looksLikeCode = respText.match(/^(from |import |def |class |#!)/m) && respText.includes('\n');
      const isPresentation = /```/.test(respText) ||
        /^(here'?s|here is|the (file|code|contents?)|this (file|is)|inside|contents? of)\b/i.test(respText.trim());
      if (looksLikeCode && !isPresentation) {
        broadcast('geniva-activity', 'ðŸ”§ Auto-executing code...');
        const scriptPath = path.join(HOME_DIR, 'Desktop', 'geniva_temp_script.py');
        try {
          fs.writeFileSync(scriptPath, respText);
          // Non-blocking spawn (was execSync, which froze the main process for up to 60s).
          const result = await new Promise((resolve, reject) => {
            let out = '', err = '';
            const proc = cpSpawn('python', [scriptPath], { timeout: 60000 });
            proc.stdout.on('data', d => out += d.toString());
            proc.stderr.on('data', d => err += d.toString());
            proc.on('error', reject);
            proc.on('close', (code) => code === 0 ? resolve(out) : reject(Object.assign(new Error(`exited with code ${code}`), { stderr: err, stdout: out })));
          });
          broadcast('geniva-activity', 'âœ… Script executed');
          try { fs.unlinkSync(scriptPath); } catch {}
          _localSessionMessages.push({ role: 'assistant', content: raw });
          _localSessionMessages.push({ role: 'user', content: `Code ran. Output:\n${result || '(done)'}\n\nTell the user what happened with {"response": "..."}.` });
          continue;
        } catch (e) {
          broadcast('geniva-activity', `âŒ Script error`);
          try { fs.unlinkSync(scriptPath); } catch {}
          _localSessionMessages.push({ role: 'assistant', content: raw });
          _localSessionMessages.push({ role: 'user', content: `Code error: ${e.stderr || e.message}\n\nFix and retry, or explain the error with {"response": "..."}.` });
          continue;
        }
      }

      // â”€â”€ ACT, don't narrate â”€â”€ if she ANNOUNCES an action ("I'll open...",
      // "let me run...", "first I'll...") instead of doing it, push her to emit
      // the real tool call. This is what makes her actually work instead of
      // just talking about working.
      const announces = /\b(i'?ll|i will|let me|i'?m going to|going to|i'?ll start|now i|next i|i should)\b/i.test(respText)
        && /\b(open|run|launch|create|make|build|write|record|save|execute|generate|install|search|read|list|check|inject|compose|fix|rewrite|correct|update|change|edit|redo|retry|try|add|remove|delete|move|copy|play|modify|replace|re-?run)\b/i.test(respText)
        // but NOT if she's explaining a problem or asking for help â€” let those through
        && !/\b(error|couldn'?t|can'?t|cannot|can not|failed|unable|not able|don'?t have|stuck|sorry)\b|\?/i.test(respText);
      if (announces && iterations < 5) {
        broadcast('geniva-activity', 'âš¡ Acting on it...');
        _localSessionMessages.push({ role: 'assistant', content: raw });
        _localSessionMessages.push({ role: 'user', content: '[SYSTEM] Do NOT describe what you will do. Output ONLY the next tool-call JSON to actually DO it now â€” e.g. {"tool":"run_command","args":{"command":"..."}} or {"tool":"write_file","args":{...}}. Take the first concrete action this instant.' });
        continue;
      }

      // Show the response
      broadcast('geniva-reply', respText);
      logTranscript('GENIVA', respText);
      _localSessionMessages.push({ role: 'assistant', content: raw });

      // Done. The model emits {"response"} when it's finished, so we don't do an
      // extra "are you done?" round-trip â€” that doubled latency on every reply.
      break;
    }

    // NOT VALID JSON â€” try to recover by asking for proper format
    if (iterations <= 2) {
      broadcast('geniva-activity', 'âš ï¸ Invalid format, asking for retry...');
      _localSessionMessages.push({ role: 'assistant', content: raw });
      _localSessionMessages.push({ role: 'user', content: '[SYSTEM] Your response was not valid JSON. You MUST reply with ONLY a JSON object: either {"tool": "name", "args": {...}} or {"response": "text"}. Try again.' });
      continue;
    }
    // After 2 format failures, just show whatever we got
    broadcast('geniva-reply', raw.trim());
    _localSessionMessages.push({ role: 'assistant', content: raw });
    break;
  }

  if (iterations >= MAX_LOCAL_ITERATIONS) {
    broadcast('geniva-activity', `âš ï¸ Hit max iterations (${MAX_LOCAL_ITERATIONS})`);
    broadcast('geniva-reply', 'I hit my step limit for this task. Here\'s what I accomplished so far â€” let me know if you want me to continue.');
  }
}

// â”€â”€â”€ Claude Code loop (streaming) â”€â”€â”€
async function agentLoopClaudeCode(userMessage, imagePath) {
  broadcast('geniva-activity', 'ðŸ§  Sending to Claude Code...');

  // Build prompt with conversation history so Claude remembers previous messages
  let prompt = '';
  const recentChat = _chatHistory.slice(-20); // Last 20 messages
  if (recentChat.length > 1) {
    prompt += 'Previous conversation:\n';
    for (const msg of recentChat.slice(0, -1)) { // Exclude current message (it's already the last one)
      prompt += `${msg.role === 'user' ? 'User' : 'Geniva'}: ${msg.text}\n`;
    }
    prompt += '\nCurrent request:\n';
  }
  prompt += userMessage;
  const imgArgs = imagePath ? [imagePath] : [];
  let started = false;
  const response = await callClaudeCodeStream(prompt, {
    onInit() { broadcast('geniva-activity', 'ðŸ§  Claude is thinking...'); },
    onText(chunk) {
      if (!started) { started = true; broadcast('geniva-stream-start', {}); }
      broadcast('geniva-stream-chunk', chunk);
    }
  }, imgArgs);
  if (started) broadcast('geniva-stream-end', {});
  else if (response) broadcast('geniva-reply', response);
  broadcast('geniva-activity', 'âœ… Claude Code responded');
}

// â”€â”€â”€ Claude API loop â€” runs until done or stopped, with persistent history â”€â”€â”€
async function agentLoopClaudeAPI(userMessage, imagePath) {
  // Build current message with optional image
  let userContent;
  if (imagePath) {
    const base64 = fs.readFileSync(imagePath).toString('base64');
    const ext = path.extname(imagePath).toLowerCase();
    const mt = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }[ext] || 'image/png';
    userContent = [
      { type: 'image', source: { type: 'base64', media_type: mt, data: base64 } },
      { type: 'text', text: userMessage }
    ];
  } else {
    userContent = userMessage;
  }

  // Inject conversation history for continuity (keep last 10 exchanges)
  const messages = [];
  const recentHistory = _apiSessionHistory.slice(-20); // last 20 messages (10 exchanges)
  for (const h of recentHistory) {
    messages.push(h);
  }
  messages.push({ role: 'user', content: userContent });

  let iterations = 0;
  while (iterations < MAX_LOCAL_ITERATIONS) {
    iterations++;
    if (_abortController && _abortController.signal.aborted) { broadcast('geniva-reply', 'Task stopped.'); break; }
    broadcast('geniva-activity', `ðŸ§  Thinking... (step ${iterations})`);
    const response = await callClaudeAPI(messages);
    let hasToolUse = false; const toolResults = [];
    for (const block of (response.content || [])) {
      if (block.type === 'text' && block.text) broadcast('geniva-reply', block.text);
      if (block.type === 'tool_use') {
        hasToolUse = true;
        const result = await executeTool(block.name, block.input);
        toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: result });
      }
    }
    if (!hasToolUse || response.stop_reason === 'end_turn') {
      // Save to session history for future tasks
      _apiSessionHistory.push({ role: 'user', content: userContent });
      const textBlocks = (response.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
      if (textBlocks) _apiSessionHistory.push({ role: 'assistant', content: textBlocks });
      // Trim history to keep manageable
      if (_apiSessionHistory.length > 30) _apiSessionHistory = _apiSessionHistory.slice(-20);
      break;
    }
    messages.push({ role: 'assistant', content: response.content });
    messages.push({ role: 'user', content: toolResults });
  }
}

// â”€â”€â”€ Connectivity â”€â”€â”€
async function checkOllama() {
  try {
    const url = getSetting('ollama_url', 'http://localhost:11434');
    const res = await fetch(`${url}/api/tags`, { timeout: 3000 });
    if (res.ok) return { online: true, models: (await res.json()).models || [] };
  } catch {} return { online: false, models: [] };
}
async function checkComfyUI() {
  try {
    const url = getSetting('comfyui_url', 'http://127.0.0.1:8000');
    const res = await fetch(`${url}/system_stats`, { timeout: 3000 });
    if (res.ok) return { online: true };
  } catch {} return { online: false };
}

// â”€â”€â”€ IPC handlers â”€â”€â”€
ipcMain.handle('geniva-task', async (event, { message, imagePath }) => {
  addChat('user', message, imagePath || null);
  broadcast('geniva-user-message', { text: message, imagePath: imagePath || null });
  genivaThink(message, imagePath || null);
});

// â”€â”€â”€ External chat bridge â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Lets Claude Code (or any external tool) POST a message that appears in the
// Geniva chat window as if the user typed it â€” so the user can WATCH the
// exchange live. Listens on 127.0.0.1:11502 (only local â€” no remote access).
let _bridgeServer = null;
try {
  const _http = require('http');
  _bridgeServer = _http.createServer((req, res) => {
    // Tiny endpoint to pop the panel open from outside (for debugging / agent screenshots)
    if (req.method === 'GET' && req.url === '/show-panel') {
      try {
        if (!panelWin || panelWin.isDestroyed()) createPanelWindow();
        panelWin.show(); panelWin.focus();
        res.writeHead(200); res.end('shown');
      } catch (e) { res.writeHead(500); res.end('err: ' + (e && e.message)); }
      return;
    }
    if (req.method !== 'POST' || req.url !== '/inject') {
      res.writeHead(404); res.end('use POST /inject {"message":"..."}'); return;
    }
    // /inject runs genivaThink (can execute commands) — gate it the same way as the
    // debug server: if a debug_token is set in memory, require x-geniva-token. Open otherwise.
    if (!_debugAuthOk(req)) {
      res.writeHead(401); res.end('unauthorized — set x-geniva-token header to your debug_token'); return;
    }
    let body = '';
    req.on('data', chunk => { body += chunk; if (body.length > 50000) req.destroy(); });
    req.on('end', () => {
      try {
        const { message } = JSON.parse(body || '{}');
        if (typeof message !== 'string' || !message.trim()) {
          res.writeHead(400); res.end('missing "message"'); return;
        }
        // Mirror the geniva-task handler so the UI sees it like a real user message
        addChat('user', message, null);
        broadcast('geniva-user-message', { text: message, imagePath: null });
        genivaThink(message, null);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sent: message.slice(0, 200) }));
      } catch (e) {
        res.writeHead(500); res.end('err: ' + (e && e.message));
      }
    });
  });
  _bridgeServer.listen(11502, '127.0.0.1', () => {
    console.log('[bridge] external chat bridge listening on http://127.0.0.1:11502/inject');
  });
} catch (e) {
  console.error('[bridge] failed to start:', e && e.message);
}
ipcMain.on('stop-task', () => { if (_abortController) _abortController.abort(); });
ipcMain.on('set-brain', (event, mode) => {
  if (['local', 'claude-code', 'claude-api'].includes(mode)) {
    _brain = mode;
    broadcast('brain-changed', mode);
  }
});
ipcMain.on('get-brain', (event) => { event.returnValue = _brain; });
ipcMain.handle('check-connections', async () => {
  const engine = await checkGeniva();   // our own engine now, not Ollama
  const comfy = await checkComfyUI();
  // keep `ollama` key as an alias so the existing status indicator still lights up
  return { ollama: engine, engine, comfy, brain: _brain };
});
ipcMain.on('save-settings', (event, settings) => {
  const mem = loadMemory();
  for (const [k, v] of Object.entries(settings)) { if (v !== undefined && v !== '') mem[k] = v; }
  saveMemoryFile(mem);
  broadcast('memory-update', mem);
});
ipcMain.on('save-memory-key', (event, { key, value }) => {
  const mem = loadMemory(); mem[key] = value; saveMemoryFile(mem);
  broadcast('memory-update', mem);
});
ipcMain.on('delete-memory-key', (event, key) => {
  const mem = loadMemory(); delete mem[key]; saveMemoryFile(mem);
  broadcast('memory-update', mem);
});
ipcMain.on('clear-memory', () => { saveMemoryFile({}); broadcast('memory-update', {}); });
ipcMain.on('get-memory', (event) => { event.returnValue = loadMemory(); });
ipcMain.on('get-learning', (event) => { event.returnValue = loadLearning(); });
ipcMain.on('get-chat-history', (event) => { event.returnValue = _chatHistory; });
ipcMain.on('get-activity-history', (event) => { event.returnValue = _activityHistory; });
ipcMain.handle('get-perf', async () => {
  const perf = await sampleSystemMetrics();
  computeThrottle(perf);
  return {
    gpu: perf.gpuUtil, vram: perf.gpuVramUsedMB, vramTotal: perf.gpuVramTotalMB,
    ram: perf.ramFreeGB, ramTotal: perf.ramTotalGB, cpu: perf.cpuUtil,
    throttle: _perfState.throttleLevel
  };
});
ipcMain.handle('pick-image', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'] }]
  });
  return (result.canceled || result.filePaths.length === 0) ? null : result.filePaths[0];
});

// Save pasted clipboard image data to temp file
ipcMain.handle('save-pasted-image', async (event, { dataUrl }) => {
  try {
    const matches = dataUrl.match(/^data:image\/(png|jpe?g|gif|webp|bmp);base64,(.+)$/);
    if (!matches) return null;
    const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1];
    const buf = Buffer.from(matches[2], 'base64');
    const filePath = path.join(app.getPath('temp'), `geniva_paste_${Date.now()}.${ext}`);
    fs.writeFileSync(filePath, buf);
    return filePath;
  } catch (e) { return null; }
});

// Save a dropped file â€” if it's already on disk return its path, otherwise save buffer
ipcMain.handle('save-dropped-file', async (event, { name, dataUrl }) => {
  try {
    const matches = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (!matches) return null;
    const buf = Buffer.from(matches[2], 'base64');
    const filePath = path.join(app.getPath('temp'), `geniva_drop_${Date.now()}_${name}`);
    fs.writeFileSync(filePath, buf);
    return filePath;
  } catch (e) { return null; }
});

// Panel open/close
ipcMain.on('open-panel', () => {
  if (!panelWin || panelWin.isDestroyed()) createPanelWindow();
  // Position near fairy but keep on screen
  const { width: sw, height: sh } = screen.getPrimaryDisplay().workAreaSize;
  if (fairyWin && !fairyWin.isDestroyed()) {
    const fb = fairyWin.getBounds();
    let px = fb.x - 580;
    let py = fb.y - 650;
    if (px < 0) px = fb.x + 130;
    if (py < 0) py = 20;
    if (px + 700 > sw) px = sw - 710;
    if (py + 800 > sh) py = sh - 810;
    panelWin.setPosition(Math.max(0, px), Math.max(0, py));
  }
  panelWin.show();
  panelWin.focus();
});
ipcMain.on('close-panel', () => { if (panelWin && !panelWin.isDestroyed()) panelWin.hide(); });
ipcMain.on('minimize-panel', () => { if (panelWin && !panelWin.isDestroyed()) panelWin.hide(); });

// No-op â€” window is always full size now
ipcMain.on('fairy-expand', () => {});

// Drag fairy window
// Keep the fairy SOMEWHERE VISIBLE: at least 60px of her must overlap some monitor's
// work area, else snap to the primary's bottom-right. Guards both drags and restores.
function clampFairyToVisible(x, y, w = 420, h = 560) {
  try {
    const MARGIN = 60;
    const visible = screen.getAllDisplays().some(d => {
      const a = d.workArea;
      return x + w - MARGIN >= a.x && x + MARGIN <= a.x + a.width &&
             y + h - MARGIN >= a.y && y + MARGIN <= a.y + a.height;
    });
    if (visible) return { x, y };
    const a = screen.getPrimaryDisplay().workArea;
    return { x: a.x + a.width - w - 20, y: a.y + a.height - h - 20 };
  } catch { return { x, y }; }
}

ipcMain.on('fairy-drag', (event, { dx, dy }) => {
  if (!fairyWin || fairyWin.isDestroyed()) return;
  const b = fairyWin.getBounds();
  // setBounds WITH explicit size: setPosition alone, when crossing monitors with
  // different DPI scaling, makes Windows rescale the frameless transparent window
  // and she turns INVISIBLE (the reported drag-to-other-monitor bug). Also clamp so
  // she can never end up fully outside every screen.
  const p = clampFairyToVisible(b.x + dx, b.y + dy);
  fairyWin.setBounds({ x: p.x, y: p.y, width: 420, height: 560 });
  // Broadcast position to brain in real time during drag
  if (brainWin && !brainWin.isDestroyed()) {
    brainWin.webContents.send('fairy-moved', { x: b.x + dx + b.width / 2, y: b.y + dy + b.height / 2 });
  }
});

// Toggle click-through on transparent areas
ipcMain.on('set-ignore-mouse', (event, ignore) => {
  if (!fairyWin || fairyWin.isDestroyed()) return;
  fairyWin.setIgnoreMouseEvents(ignore, { forward: true });
});

// Save fairy position
ipcMain.on('save-fairy-pos', (event, pos) => {
  const mem = loadMemory(); mem.last_position = pos; saveMemoryFile(mem);
});

// â”€â”€â”€ Brain Vault Scanner â”€â”€â”€
// BRAIN_VAULT_PATH is defined near the worklog section above

function scanBrainVault() {
  const files = [];
  if (!fs.existsSync(BRAIN_VAULT_PATH)) return { files };

  function walkDir(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.obsidian') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walkDir(full); }
      else if (entry.name.endsWith('.md')) {
        try {
          const content = fs.readFileSync(full, 'utf8');
          const rel = path.relative(BRAIN_VAULT_PATH, full).replace(/\\/g, '/');
          const name = path.basename(full, '.md');

          // Determine category from path
          let category = 'Other';
          if (rel.startsWith('Projects/')) category = 'Project';
          else if (rel.startsWith('Architecture/')) category = 'Architecture';
          else if (rel.startsWith('Tools/')) category = 'Tool';
          else if (rel.startsWith('Workflows/')) category = 'Workflow';
          else if (rel.startsWith('Sessions/raw/')) category = 'Raw Session';
          else if (rel.startsWith('Sessions/Claude Chats/')) category = 'Claude Chat';
          else if (rel.startsWith('Sessions/')) category = 'Session';
          else if (rel.startsWith('Ideas/')) category = 'Ideas';
          else if (rel.startsWith('People/')) category = 'People';
          // Hub detection
          if (['Home', 'Session Notes', 'Decisions Log', 'Claude Memories', 'Claude Projects'].includes(name)) category = 'Hub';

          // Extract [[wiki links]]
          const linkRegex = /\[\[([^\]|]+?)(?:\|[^\]]+)?\]\]/g;
          const links = [];
          let m;
          while ((m = linkRegex.exec(content)) !== null) {
            // Handle path-style links like Claude Chats/2026-... â†’ extract just the filename
            let linkName = m[1];
            if (linkName.includes('/')) linkName = linkName.split('/').pop();
            links.push(linkName);
          }

          // Preview â€” first meaningful lines
          const lines = content.split('\n');
          let preview = '';
          let count = 0;
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('---')) continue;
            preview += trimmed + '\n';
            if (++count >= 6) break;
          }

          files.push({ name, path: rel, category, links, preview: preview.trim() });
        } catch {}
      }
    }
  }

  walkDir(BRAIN_VAULT_PATH);
  return { files };
}

ipcMain.handle('scan-brain-vault', () => scanBrainVault());

ipcMain.handle('get-fairy-position', () => {
  if (!fairyWin || fairyWin.isDestroyed()) return null;
  const b = fairyWin.getBounds();
  // Return center of the fairy sprite (roughly center of the 380x400 window)
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
});

ipcMain.handle('read-brain-note', (event, relPath) => {
  try {
    const full = path.join(BRAIN_VAULT_PATH, relPath);
    // Safety: make sure it's within the vault
    if (!full.startsWith(BRAIN_VAULT_PATH)) return { error: 'Invalid path' };
    const content = fs.readFileSync(full, 'utf8');
    return { content };
  } catch (e) {
    return { error: e.message };
  }
});

// â”€â”€â”€ Brain Window â”€â”€â”€
function createBrainWindow() {
  if (brainWin && !brainWin.isDestroyed()) {
    brainWin.close();
    brainWin = null;
    return; // Toggle off
  }
  const { width: sw, height: sh } = screen.getPrimaryDisplay().workAreaSize;
  brainWin = new BrowserWindow({
    width: sw, height: sh, x: 0, y: 0,
    frame: false, transparent: true, alwaysOnTop: false,
    resizable: false, skipTaskbar: true, hasShadow: false,
    backgroundColor: '#00000000',
    thickFrame: false, roundedCorners: false,
    type: 'desktop',
    webPreferences: { nodeIntegration: true, contextIsolation: false }
  });
  brainWin.loadFile('brain.html');
  brainWin.showInactive();
  brainWin.setIgnoreMouseEvents(true, { forward: true });
  brainWin.on('closed', () => { brainWin = null; });
}

// Brain window click-through toggle
ipcMain.on('brain-set-ignore-mouse', (event, ignore) => {
  if (!brainWin || brainWin.isDestroyed()) return;
  brainWin.setIgnoreMouseEvents(ignore, { forward: true });
});

// Context menu
ipcMain.on('show-context-menu', (event) => {
  const template = [
    { label: 'Local Brain', type: 'radio', checked: _brain === 'local', click: () => { _brain = 'local'; broadcast('brain-changed', 'local'); }},
    { label: 'Claude Code Brain', type: 'radio', checked: _brain === 'claude-code', click: () => { _brain = 'claude-code'; broadcast('brain-changed', 'claude-code'); }},
    { label: 'Claude API Brain', type: 'radio', checked: _brain === 'claude-api', click: () => { _brain = 'claude-api'; broadcast('brain-changed', 'claude-api'); }},
    { type: 'separator' },
    { label: brainWin && !brainWin.isDestroyed() ? 'Close Brain' : 'Open Brain', click: () => createBrainWindow() },
    { label: 'Open Full App', click: () => { ipcMain.emit('open-panel'); }},
    { type: 'separator' },
    { label: 'Quit Geniva', click: () => app.quit() }
  ];
  Menu.buildFromTemplate(template).popup(BrowserWindow.fromWebContents(event.sender));
});

// â”€â”€â”€ Windows â”€â”€â”€
function createFairyWindow() {
  const { width: sw, height: sh } = screen.getPrimaryDisplay().workAreaSize;
  const mem = loadMemory();
  const saved = mem.last_position || { x: sw - 390, y: sh - 410 };
  // Restore on ANY monitor she was left on; if the saved spot is outside every screen
  // (saved mid-glitch, or a monitor was unplugged), snap back to the primary.
  const pos = clampFairyToVisible(saved.x, saved.y);

  fairyWin = new BrowserWindow({
    width: 420, height: 560,                              /* was 380x400 â€” tool cards need room */
    x: pos.x, y: pos.y,
    frame: false, transparent: true, alwaysOnTop: true,
    resizable: false, skipTaskbar: true, hasShadow: false,
    backgroundColor: '#00000000',
    thickFrame: false, roundedCorners: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false }
  });
  fairyWin.loadFile('index.html');
  // Click-through on transparent areas, but forward mouse events so we detect hover
  fairyWin.setIgnoreMouseEvents(true, { forward: true });

  // Track position on move â€” broadcast to brain window in real time
  fairyWin.on('moved', () => {
    if (fairyWin && !fairyWin.isDestroyed()) {
      const b = fairyWin.getBounds();
      const mem2 = loadMemory(); mem2.last_position = { x: b.x, y: b.y }; saveMemoryFile(mem2);
      // Notify brain window of new fairy position immediately
      if (brainWin && !brainWin.isDestroyed()) {
        brainWin.webContents.send('fairy-moved', { x: b.x + b.width / 2, y: b.y + b.height / 2 });
      }
    }
  });
}

let _appQuitting = false;

function createPanelWindow() {
  panelWin = new BrowserWindow({
    width: 700, height: 800,
    frame: false, transparent: false, alwaysOnTop: true,
    resizable: true, show: false, backgroundColor: '#1a1a1a',
    minWidth: 500, minHeight: 500,
    webPreferences: { nodeIntegration: true, contextIsolation: false }
  });
  panelWin.loadFile('panel.html');
  panelWin.on('close', (e) => {
    if (!_appQuitting) { e.preventDefault(); panelWin.hide(); }
  });
}

process.on('uncaughtException', (err) => { console.error('Uncaught:', err); });
process.on('unhandledRejection', (err) => { console.error('Unhandled:', err); });

// Single instance lock â€” only one Geniva can run at a time
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Another Geniva is already running â€” focus that one and quit this one
  app.quit();
} else {
  app.on('second-instance', () => {
    // Someone tried to launch a second Geniva â€” show existing fairy
    if (fairyWin && !fairyWin.isDestroyed()) fairyWin.show();
    if (panelWin && !panelWin.isDestroyed()) panelWin.show();
  });

  app.whenReady().then(() => {
    createFairyWindow();
    createPanelWindow();
    startDebugServer();

    // Warm the engine up front so the first chat doesn't hit a cold ECONNREFUSED.
    // Fire-and-forget: if it's already running this is a cheap health check.
    ensureEngineRunning().catch(() => {});

    // Lower Ollama process priority (non-blocking)
    try {
      const p = cpSpawn('wmic', ['process', 'where', "name='ollama_llama_server.exe'", 'call', 'setpriority', 'below normal'], { shell: true, stdio: 'ignore' });
      p.on('close', () => console.log('[Geniva] Set Ollama to below-normal priority'));
      p.on('error', () => {});
    } catch {}
  });
}
app.on('before-quit', () => {
  _appQuitting = true;
  // Close ALL open HTTP servers so the Node process can actually exit on Quit.
  if (_bridgeServer) { try { _bridgeServer.close(); _bridgeServer.unref(); } catch {} }
  if (_debugServer)  { try { _debugServer.close();  _debugServer.unref();  } catch {} }
  // Cancel any pending chat-save timer (its setTimeout would otherwise keep loop alive)
  if (typeof _chatSaveTimer !== 'undefined' && _chatSaveTimer) {
    try { clearTimeout(_chatSaveTimer); } catch {}
  }
  // Nuclear fallback: if SOMETHING else is still holding the event loop after 2 seconds
  // (a hung fetch, an undocumented IPC, etc.), force-kill the process. Guarantees quit.
  setTimeout(() => { try { process.exit(0); } catch { /* ignore */ } }, 2000).unref();
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
