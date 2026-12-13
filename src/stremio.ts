import type { AppConfig } from './config.js';
import { encodeStreamPairToken, isValidSignedTokenFormat } from './encoding.js';
import { displayFilename, displaySize } from './format.js';
import type { StreamPairConfig, StremioManifest, StremioStream } from './types.js';

/**
 * JSON safe to embed inside an inline <script>: JSON.stringify alone does not
 * escape `</script>`, so a reflected value could break out of the element.
 */
function embedJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/[&<>"]/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'
  );
}

export function buildManifest(): StremioManifest {
  return {
    id: 'community.audioswap.remux',
    version: '1.6.0',
    name: 'audioswap',
    description:
      'Substitui ou injeta faixa de áudio combinando streams de um add-on Stremio sob demanda via HTTP Range requests e FFmpeg.',
    resources: ['stream'],
    types: ['movie', 'series', 'other'],
    catalogs: [],
    behaviorHints: {
      configurable: true,
      configurationRequired: false,
    },
  };
}

function modeLabel(audioMode: StreamPairConfig['audioMode']): string {
  switch (audioMode) {
    case 'add':
      return 'Novo áudio principal + original';
    case 'add-keep-original':
      return 'Original + novo áudio secundário';
    case 'original':
      return 'Áudio original';
    default:
      return 'Áudio trocado';
  }
}

function sourceLine(icon: string, filename: string | undefined, size: string | undefined, url: string): string {
  return `${icon} ${displaySize(size)} · ${displayFilename(filename, url)}`;
}

function sizeSummary(pair: StreamPairConfig): string {
  const parts = [pair.videoSize, pair.audioSize].map(displaySize).filter((value) => value !== '—');
  return parts.length > 0 ? parts.join(' + ') : 'tamanho ?';
}

export function buildStreamsForPairs(
  pairs: StreamPairConfig[],
  baseUrl: string
): StremioStream[] {
  const streams: StremioStream[] = [];
  // Dedup by pair identity, not by token: encrypted tokens use a random IV,
  // so identical pairs intentionally produce different tokens.
  const seenPairs = new Set<string>();

  for (const pair of pairs) {
    // The release's own audio is only a video source. Stream options are
    // always the PT-BR dubbed version of that video.
    if (pair.audioMode === 'original') continue;

    const pairKey = JSON.stringify([
      pair.videoUrl, pair.audioUrl, pair.audioMode, pair.format, pair.audioOffsetMs,
      pair.videoHeaders || null, pair.audioHeaders || null,
    ]);
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    const token = encodeStreamPairToken(pair);
    const hlsUrl = `${baseUrl}/hls/${encodeURIComponent(token)}/playlist.m3u8`;

    const headerLine = pair.title ? `📌 ${pair.title}\n` : '';
    const videoLine = sourceLine('🎬', pair.videoFilename, pair.videoSize, pair.videoUrl);
    const sameSource = pair.videoUrl === pair.audioUrl;
    const audioLine = sameSource
      ? '🔊 mesma release · faixa PT-BR'
      : sourceLine('🔊', pair.audioFilename, pair.audioSize, pair.audioUrl);
    const offsetPart = pair.audioOffsetMs !== 0 ? ` · sync ${pair.audioOffsetMs}ms` : '';

    streams.push({
      name: `🔄 Dublado PT-BR · ${sizeSummary(pair)}`,
      title: `${headerLine}${videoLine}\n${audioLine}\n⚙️ ${modeLabel(pair.audioMode)} · HLS (seek nativo)${offsetPart}`,
      url: hlsUrl,
      behaviorHints: {
        notWebReady: false,
        bingeGroup: `audioswap-hls-dub-${pair.audioMode}`,
      },
    });
  }

  return streams;
}

export function renderConfigureHtml(config: AppConfig, existingConfigToken?: string): string {
  const baseUrl = config.publicUrl;
  // Never reflect a value that is not shaped like a token we issued.
  const safeExistingToken =
    existingConfigToken && isValidSignedTokenFormat(existingConfigToken) ? existingConfigToken : '';
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>audioswap — Configuração Stremio / Nuvio</title>
  <style>
    :root { color-scheme: dark; --bg: #0f1117; --card: #181b24; --border: #2a2f3d; --accent: #7c5cff; --green: #22c55e; --red: #ef4444; --text: #e6e8ef; --muted: #9aa3b2; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); padding: 2rem 1rem; }
    .wrap { max-width: 860px; margin: 0 auto; }
    h1 { margin: 0 0 0.4rem; font-size: 1.6rem; }
    h2 { margin: 0 0 0.75rem; font-size: 1.15rem; }
    p.sub { margin: 0 0 1.5rem; color: var(--muted); }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 1.25rem; margin-bottom: 1.25rem; }
    label { display: block; font-size: 0.85rem; color: var(--muted); margin-bottom: 0.35rem; margin-top: 0.85rem; }
    label:first-child { margin-top: 0; }
    input, select { width: 100%; padding: 0.65rem 0.75rem; border-radius: 8px; border: 1px solid var(--border); background: #0f1117; color: var(--text); font-size: 0.95rem; }
    .row { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 0.75rem; }
    .row2 { display: grid; grid-template-columns: 1fr 2fr; gap: 0.75rem; }
    @media (max-width: 640px) { .row, .row2 { grid-template-columns: 1fr; } }
    .actions { display: flex; flex-wrap: wrap; gap: 0.75rem; margin-top: 1.1rem; }
    button, a.btn { cursor: pointer; border: 0; border-radius: 8px; padding: 0.65rem 1.05rem; font-size: 0.92rem; font-weight: 600; text-decoration: none; display: inline-flex; align-items: center; gap: 0.4rem; }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    .primary { background: var(--accent); color: #fff; }
    .secondary { background: #262b38; color: var(--text); }
    .danger { background: var(--red); color: #fff; padding: 0.35rem 0.65rem; font-size: 0.8rem; }
    pre { background: #0b0d12; border: 1px solid var(--border); border-radius: 8px; padding: 0.75rem; overflow-x: auto; font-size: 0.85rem; word-break: break-all; white-space: pre-wrap; }
    .hidden { display: none; }
    .stream-item { border: 1px solid var(--border); border-radius: 8px; padding: 0.7rem; margin-top: 0.5rem; background: #10131b; display: flex; justify-content: space-between; align-items: center; gap: 0.75rem; }
    .stream-info { font-size: 0.85rem; overflow: hidden; }
    .stream-info strong { display: block; color: var(--text); }
    .stream-info span { color: var(--muted); word-break: break-all; }
    .stream-btns { display: flex; gap: 0.4rem; flex-shrink: 0; }
    .badge { font-size: 0.75rem; padding: 0.2rem 0.5rem; border-radius: 6px; background: #262b38; color: var(--muted); }
    .hint { font-size: 0.78rem; color: var(--muted); margin: 0.45rem 0 0; line-height: 1.45; }
    .hint code { background: #0b0d12; border: 1px solid var(--border); border-radius: 4px; padding: 0.05rem 0.3rem; font-size: 0.75rem; word-break: break-all; }
    .ok { color: var(--green); }
    .err { color: var(--red); }
    .stream-info .file { display: block; color: var(--text); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.8rem; word-break: break-all; }
    .stream-info .meta { display: block; color: var(--muted); font-size: 0.78rem; margin-top: 0.2rem; }
    .picked { font-size: 0.78rem; color: var(--muted); margin-top: 0.3rem; word-break: break-all; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>audioswap</h1>
    <p class="sub">Substitua ou injete uma faixa de áudio combinando vídeo + áudio de um add-on Stremio (ex.: AIOStreams), sob demanda.</p>

    <div class="card">
      <h2>1. Configurar Add-on para Stremio / Nuvio</h2>
      <label for="adminToken">Admin Token (APIs de configuração)</label>
      <input id="adminToken" type="password" autocomplete="off" />
      <p class="hint">
        Defina <code>ADMIN_TOKEN</code> no <code>.env</code> e cole aqui. Necessário para
        testar/buscar/salvar pares e gerar a URL assinada. Sem ele, as APIs só funcionam via localhost.
        O token fica guardado só nesta aba do navegador.
      </p>
      <label for="upstreamManifestUrl">URL do Add-on de Origem (manifest.json)</label>
      <input id="upstreamManifestUrl" type="url" />
      <p class="hint">
        Add-on local? Se for outro container use <code>http://nome-do-container:PORTA/manifest.json</code>.
        Se roda direto no host use o IP da LAN do servidor, ex.: <code>http://IP-DO-HOST:PORTA/manifest.json</code>
        (<code>127.0.0.1</code>/<code>localhost</code> aponta para dentro do container).
        O servidor busca o add-on, então a TV não precisa alcançar esse endereço.
      </p>
      <div class="actions">
        <button class="secondary" type="button" onclick="testUpstream()">Testar conexão com o add-on</button>
      </div>
      <div id="upstreamTest" style="margin-top: 0.5rem;"></div>

      <label for="audioAddonManifestUrl">URL de Add-on Secundário só para Áudio (opcional)</label>
      <input id="audioAddonManifestUrl" type="url" placeholder="Deixe vazio para parear streams do mesmo add-on acima" />

      <label for="audioKeywords">Palavras-chave para identificar faixas de áudio (separadas por vírgula)</label>
      <input id="audioKeywords" type="text" value="dublado, pt-br, ptbr, portugues, brazilian" />

      <label for="badKeywords">Palavras-chave ruins (uploaders com propaganda/adicional no início)</label>
      <input id="badKeywords" type="text" value="${escapeHtmlAttr(config.badKeywords.join(', '))}" />

      <!-- The Stremio list is HLS-only now (fMP4 cannot seek); kept hidden for /remux. -->
      <input id="format" type="hidden" value="fmp4" />

      <div class="row">
        <div>
          <label for="audioMode">Modo de Áudio</label>
          <select id="audioMode">
            <option value="replace">Substituir áudio original (só o novo)</option>
            <option value="add">Novo áudio principal + manter original</option>
            <option value="add-keep-original">Manter original + novo áudio secundário</option>
          </select>
        </div>
        <div>
          <label for="audioOffsetMs">Sync Offset (ms)</label>
          <input id="audioOffsetMs" type="number" value="0" step="50" min="-60000" max="60000" />
        </div>
        <div>
          <label for="maxPairs">Máximo de Opções (Pares)</label>
          <input id="maxPairs" type="number" value="${config.maxDubPairs}" step="1" min="1" max="30" />
        </div>
      </div>

      <div class="actions">
        <button class="primary" type="button" onclick="generateAddonUrl()">Gerar URL do Add-on</button>
      </div>

      <div id="addonOutput" class="hidden" style="margin-top: 1rem;">
        <label>URL do Add-on (cole no Stremio ou Nuvio)</label>
        <pre id="manifestUrl"></pre>
        <div class="actions">
          <a id="stremioInstall" class="btn primary" href="#">Instalar no Stremio</a>
          <button class="secondary" type="button" onclick="copyText('manifestUrl')">Copiar URL do Manifesto</button>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>2. Buscar no Add-on e Salvar Par por Título (Opcional)</h2>
      <p class="sub" style="margin-bottom: 0.75rem;">Busque os streams de um filme/série direto no add-on acima, escolha qual é o Vídeo e qual é o Áudio, e salve. Quando o Stremio/Nuvio abrir esse título, o par salvo será exibido imediatamente.</p>
      <div class="row2">
        <div>
          <label for="searchType">Tipo</label>
          <select id="searchType">
            <option value="movie">Filme (movie)</option>
            <option value="series">Série (series)</option>
          </select>
        </div>
        <div>
          <label for="searchId">IMDb ID (ex: tt0133093 ou tt0903747:1:1)</label>
          <input id="searchId" type="text" placeholder="tt0133093" />
        </div>
      </div>
      <div class="actions">
        <button class="secondary" type="button" onclick="searchUpstream()">Buscar Streams no Add-on</button>
      </div>
      <div id="searchResults" style="margin-top: 0.75rem;"></div>

      <div id="selectedPairBox" class="hidden" style="margin-top: 1rem; border-top: 1px solid var(--border); padding-top: 1rem;">
        <label>Título do Par</label>
        <input id="pairTitle" type="text" placeholder="Ex: Matrix 4K + Áudio PT-BR" />
        <label>Vídeo Selecionado</label>
        <input id="selectedVideoUrl" type="url" />
        <div id="selectedVideoInfo" class="picked"></div>
        <label>Áudio Selecionado</label>
        <input id="selectedAudioUrl" type="url" />
        <div id="selectedAudioInfo" class="picked"></div>
        <div class="actions">
          <button class="primary" type="button" onclick="savePair()">Salvar Par para este Título</button>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>3. Pares Salvos / Processados no Servidor</h2>
      <div id="savedPairsList"><span class="badge">Carregando...</span></div>
    </div>

    <div class="card">
      <h2>4. Caches de áudio e pesquisas</h2>
      <p class="sub" style="margin-bottom: 0.75rem;">
        Limpa os áudios extraídos em disco, os segmentos HLS em RAM e os resultados de probe/pesquisa.
        O botão ativa depois que o Admin Token é informado.
      </p>
      <button id="clearCacheBtn" class="secondary" type="button" disabled onclick="clearCaches()">
        Limpar caches de áudio/pesquisas
      </button>
      <div id="clearCacheResult" style="margin-top: 0.5rem;"></div>
    </div>
  </div>

  <script>
    const BASE_URL = ${embedJson(baseUrl)};
    const BAD_KEYWORDS_DEFAULT = ${embedJson(config.badKeywords)};
    const EXISTING_TOKEN = ${embedJson(safeExistingToken)};
    let fetchedStreams = [];

    function adminHeaders(extra) {
      const token = document.getElementById('adminToken').value.trim();
      return Object.assign({ 'Content-Type': 'application/json' }, extra || {}, token ? { 'x-admin-token': token } : {});
    }

    function updateAdminDependentButtons() {
      const hasToken = document.getElementById('adminToken').value.trim().length > 0;
      document.getElementById('clearCacheBtn').disabled = !hasToken;
    }

    async function clearCaches() {
      const el = document.getElementById('clearCacheResult');
      if (!document.getElementById('adminToken').value.trim()) {
        el.innerHTML = '<span class="badge err">Informe o Admin Token primeiro.</span>';
        return;
      }
      el.innerHTML = '<span class="badge">Limpando caches...</span>';
      try {
        const res = await fetch('/api/clear-cache', {
          method: 'POST',
          headers: adminHeaders(),
          body: '{}',
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Falha ao limpar caches.');
        const mb = (data.audioBytesCleared / (1024 * 1024)).toFixed(1);
        el.innerHTML =
          '<span class="badge ok">Caches limpos</span> ' +
          '<span class="badge">' + data.audioFilesCleared + ' áudio(s) / ' + mb + ' MB</span> ' +
          '<span class="badge">' + data.segmentsCleared + ' segmento(s)</span> ' +
          '<span class="badge">' + (data.probesCleared + data.audioTrackProbesCleared) + ' probe(s)</span>';
      } catch (err) {
        el.innerHTML = '<span class="badge err">' + escapeHtml(err.message) + '</span>';
      }
    }

    async function generateAddonUrl() {
      const upstreamManifestUrl = document.getElementById('upstreamManifestUrl').value.trim();
      const audioAddonManifestUrl = document.getElementById('audioAddonManifestUrl').value.trim();
      const keywordsRaw = document.getElementById('audioKeywords').value;
      const audioKeywords = keywordsRaw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      const badKeywordsRaw = document.getElementById('badKeywords').value;
      const badKeywords = badKeywordsRaw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

      const cfg = {
        upstreamManifestUrl: upstreamManifestUrl || undefined,
        audioAddonManifestUrl: audioAddonManifestUrl || undefined,
        audioKeywords,
        badKeywords,
        defaultAudioMode: document.getElementById('audioMode').value,
        defaultFormat: document.getElementById('format').value,
        defaultAudioOffsetMs: Number(document.getElementById('audioOffsetMs').value || 0),
        maxPairs: Number(document.getElementById('maxPairs').value || ${config.maxDubPairs}),
      };

      try {
        const res = await fetch('/api/sign-config', {
          method: 'POST',
          headers: adminHeaders(),
          body: JSON.stringify(cfg),
        });
        const data = await res.json();
        if (!res.ok || !data.token) throw new Error(data.error || 'Falha ao assinar a configuração.');
        const manifest = BASE_URL + '/' + data.token + '/manifest.json';
        document.getElementById('manifestUrl').textContent = manifest;
        document.getElementById('stremioInstall').href = manifest.replace(/^https?:\\/\\//, 'stremio://');
        document.getElementById('addonOutput').classList.remove('hidden');
      } catch (err) {
        alert(err.message);
      }
    }

    async function searchUpstream() {
      const manifestUrl = document.getElementById('upstreamManifestUrl').value.trim();
      const type = document.getElementById('searchType').value;
      const id = document.getElementById('searchId').value.trim();
      const container = document.getElementById('searchResults');
      if (!manifestUrl || !id) {
        alert('Informe a URL do Add-on de Origem e o IMDb ID.');
        return;
      }
      container.innerHTML = '<span class="badge">Buscando streams no add-on...</span>';
      try {
        const res = await fetch('/api/upstream-streams?manifestUrl=' + encodeURIComponent(manifestUrl) + '&type=' + encodeURIComponent(type) + '&id=' + encodeURIComponent(id), { headers: adminHeaders() });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Erro ao buscar');
        fetchedStreams = data.streams || [];
        if (fetchedStreams.length === 0) {
          container.innerHTML = '<span class="badge">Nenhum stream com URL direta encontrado para este ID.</span>';
          return;
        }
        container.innerHTML = fetchedStreams.map((s, idx) => {
          const meta = extractMetaClient(s);
          const extra = [s.name, s.title].filter(Boolean).join(' • ').split('\\n')[0].slice(0, 100);
          return '<div class="stream-item"><div class="stream-info">' +
            '<span class="file">🎬 ' + escapeHtml(meta.filename) + '</span>' +
            '<span class="meta">' + escapeHtml(meta.size) + (extra ? ' · ' + escapeHtml(extra) : '') + '</span>' +
            '</div><div class="stream-btns">' +
            '<button class="secondary" type="button" onclick="pickVideo(' + idx + ')">Usar Vídeo</button>' +
            '<button class="secondary" type="button" onclick="pickAudio(' + idx + ')">Usar Áudio</button>' +
            '</div></div>';
        }).join('');
      } catch (err) {
        container.innerHTML = '<span class="badge">Erro: ' + escapeHtml(err.message) + '</span>';
      }
    }

    let pickedVideoHeaders = undefined;
    let pickedAudioHeaders = undefined;
    let pickedVideoMeta = { filename: undefined, size: undefined };
    let pickedAudioMeta = { filename: undefined, size: undefined };

    function formatBytes(bytes) {
      if (!bytes || bytes <= 0) return '';
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let value = bytes;
      let i = 0;
      while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1; }
      return value.toFixed(i >= 2 ? 2 : 0) + ' ' + units[i];
    }

    function filenameFromUrl(url) {
      try {
        const u = new URL(url);
        const q = u.searchParams.get('file') || u.searchParams.get('filename');
        if (q) return decodeURIComponent(q);
        return decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
      } catch { return ''; }
    }

    const MEDIA_RE = /([^\\s/\\\\"'<>]+\\.(?:mkv|mp4|m4v|avi|mov|ts|m2ts|webm|flv|wmv|mpg|mpeg))\\s*$/i;

    function shortenFilename(name, max) {
      max = max || 110;
      const clean = String(name || '').replace(/\\s+/g, ' ').trim();
      if (clean.length <= max) return clean;
      const head = Math.floor(max * 0.62);
      return clean.slice(0, head).trimEnd() + '…' + clean.slice(-(max - head - 1));
    }

    function extractMetaClient(s) {
      const lines = [s.title, s.description]
        .filter(Boolean).join('\\n').split(/\\r?\\n/).map(l => l.trim()).filter(Boolean);
      let filename = (s.behaviorHints && s.behaviorHints.filename ? s.behaviorHints.filename : '').trim();
      if (!filename) {
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          const m = MEDIA_RE.exec(lines[i]);
          if (m) { filename = m[1]; break; }
        }
      }
      if (!filename && lines.length > 0) filename = lines[0];
      const urlFilename = filenameFromUrl(s.url || '');
      if (urlFilename) {
        const current = filename.replace(/[-_.\\s]+$/, '').toLowerCase();
        const looksTruncated = !filename ||
          !/\\.(mkv|mp4|m4v|avi|mov|ts|m2ts|webm|flv|wmv|mpg|mpeg)$/i.test(filename) ||
          (urlFilename.length > filename.length && current.length > 8 && urlFilename.toLowerCase().startsWith(current));
        if (looksTruncated) filename = urlFilename;
      }
      if (!filename) filename = 'arquivo sem nome';
      let size = undefined;
      if (s.behaviorHints && typeof s.behaviorHints.videoSize === 'number' && s.behaviorHints.videoSize > 0) {
        size = formatBytes(s.behaviorHints.videoSize);
      } else {
        const m = /\\b(\\d+(?:[.,]\\d+)?)\\s*(TB|TIB|GB|GIB|MB|MIB)\\b(?!ps)/i.exec(lines.join(' '));
        if (m) size = m[1].replace(',', '.') + ' ' + m[2].toUpperCase();
      }
      return { filename: shortenFilename(filename || 'arquivo sem nome'), size: size || '—' };
    }

    function pickVideo(idx) {
      const s = fetchedStreams[idx];
      if (!s) return;
      document.getElementById('selectedVideoUrl').value = s.url;
      pickedVideoHeaders = s.behaviorHints && s.behaviorHints.proxyHeaders && s.behaviorHints.proxyHeaders.request;
      pickedVideoMeta = extractMetaClient(s);
      document.getElementById('selectedVideoInfo').textContent = '🎬 ' + pickedVideoMeta.size + ' · ' + pickedVideoMeta.filename;
      document.getElementById('selectedPairBox').classList.remove('hidden');
    }

    function pickAudio(idx) {
      const s = fetchedStreams[idx];
      if (!s) return;
      document.getElementById('selectedAudioUrl').value = s.url;
      pickedAudioHeaders = s.behaviorHints && s.behaviorHints.proxyHeaders && s.behaviorHints.proxyHeaders.request;
      pickedAudioMeta = extractMetaClient(s);
      document.getElementById('selectedAudioInfo').textContent = '🔊 ' + pickedAudioMeta.size + ' · ' + pickedAudioMeta.filename;
      document.getElementById('selectedPairBox').classList.remove('hidden');
    }

    async function testUpstream() {
      const el = document.getElementById('upstreamTest');
      const manifestUrl = document.getElementById('upstreamManifestUrl').value.trim();
      if (!manifestUrl) {
        el.innerHTML = '<span class="badge err">Informe a URL do manifest.json primeiro.</span>';
        return;
      }
      el.innerHTML = '<span class="badge">Testando a partir do servidor...</span>';
      try {
        const res = await fetch('/api/test-addon?manifestUrl=' + encodeURIComponent(manifestUrl), { headers: adminHeaders() });
        const d = await res.json();
        if (!res.ok || !d.ok) {
          el.innerHTML = '<span class="badge err">Falhou: ' + escapeHtml(d.error || 'erro desconhecido') + '</span>' +
            (d.hint ? '<p class="hint">' + escapeHtml(d.hint) + '</p>' : '');
          return;
        }
        el.innerHTML = '<span class="badge ok">Conectado</span> ' +
          '<span class="badge">' + escapeHtml(d.name || d.id || 'add-on') + (d.version ? ' ' + escapeHtml(d.version) : '') + '</span> ' +
          '<span class="badge">stream: ' + (d.hasStream ? 'sim' : 'não') + '</span> ' +
          '<span class="badge">' + escapeHtml((d.types || []).join(', ') || '—') + '</span>' +
          '<p class="hint">Base usada: <code>' + escapeHtml(d.baseUrl || '') + '</code></p>' +
          (d.hint ? '<p class="hint">' + escapeHtml(d.hint) + '</p>' : '');
      } catch (err) {
        el.innerHTML = '<span class="badge err">Falhou: ' + escapeHtml(err.message) + '</span>';
      }
    }

    async function savePair() {
      const id = document.getElementById('searchId').value.trim() || '*';
      const videoUrl = document.getElementById('selectedVideoUrl').value.trim();
      const audioUrl = document.getElementById('selectedAudioUrl').value.trim();
      const title = document.getElementById('pairTitle').value.trim();
      if (!videoUrl || !audioUrl) {
        alert('Selecione Vídeo e Áudio.');
        return;
      }
      const res = await fetch('/api/pairs', {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          id,
          title: title || undefined,
          videoUrl,
          audioUrl,
          audioMode: document.getElementById('audioMode').value,
          format: document.getElementById('format').value,
          audioOffsetMs: Number(document.getElementById('audioOffsetMs').value || 0),
          videoFilename: pickedVideoMeta.filename,
          videoSize: pickedVideoMeta.size,
          audioFilename: pickedAudioMeta.filename,
          audioSize: pickedAudioMeta.size,
          videoHeaders: pickedVideoHeaders,
          audioHeaders: pickedAudioHeaders,
        }),
      });
      if (!res.ok) {
        const d = await res.json();
        alert(d.error || 'Falha ao salvar par');
        return;
      }
      await loadSavedPairs();
    }

    async function loadSavedPairs() {
      const el = document.getElementById('savedPairsList');
      try {
        const res = await fetch('/api/pairs', { headers: adminHeaders() });
        const data = await res.json();
        const list = data.pairs || [];
        if (list.length === 0) {
          el.innerHTML = '<span class="badge">Nenhum par salvo manualmente ainda.</span>';
          return;
        }
        el.innerHTML = list.map((p, idx) => (
          '<div class="stream-item"><div class="stream-info"><strong>[' + escapeHtml(p.id) + '] ' + escapeHtml(p.title || 'Sem título') + '</strong>' +
          '<span class="file">🎬 ' + escapeHtml(p.videoSize || '—') + ' · ' + escapeHtml(p.videoFilename || p.videoUrl || '') + '</span>' +
          '<span class="file">🔊 ' + escapeHtml(p.audioSize || '—') + ' · ' + escapeHtml(p.audioFilename || p.audioUrl || '') + '</span>' +
          '<span class="meta">Modo: ' + escapeHtml(p.audioMode) + ' · Formato: ' + escapeHtml(p.format) + (p.audioOffsetMs ? ' · Sync: ' + escapeHtml(String(p.audioOffsetMs)) + 'ms' : '') + '</span>' +
          '</div><button class="danger" type="button" onclick="deletePair(' + idx + ')">Remover</button></div>'
        )).join('');
      } catch {
        el.innerHTML = '<span class="badge">Informe o Admin Token para carregar os pares.</span>';
      }
    }

    async function deletePair(idx) {
      await fetch('/api/pairs/' + idx, { method: 'DELETE', headers: adminHeaders() });
      await loadSavedPairs();
    }

    function copyText(id) {
      navigator.clipboard.writeText(document.getElementById(id).textContent);
    }

    function escapeHtml(str) {
      return String(str).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    if (EXISTING_TOKEN) {
      try {
        const payload = EXISTING_TOKEN.split('.')[0];
        const padded = payload + '='.repeat((4 - (payload.length % 4)) % 4);
        const json = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
        const parsed = JSON.parse(json);
        if (parsed.upstreamManifestUrl) document.getElementById('upstreamManifestUrl').value = parsed.upstreamManifestUrl;
        if (parsed.audioAddonManifestUrl) document.getElementById('audioAddonManifestUrl').value = parsed.audioAddonManifestUrl;
        if (Array.isArray(parsed.audioKeywords)) {
          const previousDefaults = ['dub', 'dublado', 'pt-br', 'ptbr', 'portugues', 'português', 'dual', 'audio', 'áudio'];
          const loaded = parsed.audioKeywords.map((value) => String(value).toLowerCase());
          const isPreviousDefault = loaded.length === previousDefaults.length &&
            previousDefaults.every((value, index) => loaded[index] === value);
          document.getElementById('audioKeywords').value = isPreviousDefault
            ? 'dublado, pt-br, ptbr, portugues, brazilian'
            : parsed.audioKeywords.join(', ');
        }
        if (Array.isArray(parsed.badKeywords)) {
          const mergedBadKeywords = Array.from(new Set([
            ...BAD_KEYWORDS_DEFAULT,
            ...parsed.badKeywords.map((value) => String(value).toLowerCase()),
          ]));
          document.getElementById('badKeywords').value = mergedBadKeywords.join(', ');
        }
        if (parsed.defaultAudioMode) document.getElementById('audioMode').value = parsed.defaultAudioMode;
        if (parsed.defaultFormat) document.getElementById('format').value = parsed.defaultFormat;
        if (parsed.defaultAudioOffsetMs !== undefined) document.getElementById('audioOffsetMs').value = parsed.defaultAudioOffsetMs;
        if (parsed.maxPairs !== undefined) document.getElementById('maxPairs').value = parsed.maxPairs;
      } catch (_) {}
    }

    // Admin token lives only for this tab (sessionStorage), never persisted
    // across browser sessions; also drop any legacy localStorage copy.
    try { localStorage.removeItem('audioswapAdminToken'); } catch (_) {}
    const savedAdminToken = sessionStorage.getItem('audioswapAdminToken');
    if (savedAdminToken) document.getElementById('adminToken').value = savedAdminToken;
    updateAdminDependentButtons();
    document.getElementById('adminToken').addEventListener('input', () => {
      updateAdminDependentButtons();
    });
    document.getElementById('adminToken').addEventListener('change', (event) => {
      const value = event.target.value.trim();
      if (value) sessionStorage.setItem('audioswapAdminToken', value);
      else sessionStorage.removeItem('audioswapAdminToken');
      updateAdminDependentButtons();
      loadSavedPairs();
    });

    loadSavedPairs();
  </script>
</body>
</html>`;
}
