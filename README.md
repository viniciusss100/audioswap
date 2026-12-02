# audioswap — Stremio / Nuvio Audio Swap & Remux
[![ci](https://github.com/viniciusss100/audioswap/actions/workflows/ci.yml/badge.svg)](https://github.com/viniciusss100/audioswap/actions/workflows/ci.yml)

[![ghcr](https://img.shields.io/badge/ghcr.io-viniciusss100%2Faudioswap-blue?logo=github)](https://github.com/viniciusss100/audioswap/pkgs/container/audioswap)

Add-on compatível com o protocolo **Stremio** e clientes como **Nuvio (ExoPlayer)** que permite substituir ou injetar uma faixa de áudio de uma URL externa em um stream de vídeo de outra URL — **sob demanda**, via **HTTP Range requests** e **FFmpeg**, sem baixar os arquivos completos para o disco.

## Como funciona (Streaming Sob Demanda sem Download Completo)

1. **Entrada (Fontes Externas -> FFmpeg):**
   - O `ffprobe` lê apenas os cabeçalhos iniciais das URLs via HTTP Range para descobrir duração e codecs.
   - O `ffmpeg` abre `videoUrl` e `audioUrl` com `-seekable 1`, `-reconnect 1`, `-reconnect_streamed 1` e `-rw_timeout`, usando **HTTP Range requests** na origem para ler apenas os trechos necessários (e saltar diretamente com `-ss` antes de `-i` quando há *seek*).
   - Headers de `behaviorHints.proxyHeaders.request` do add-on de origem (ex.: `Authorization`, `Referer`) são repassados tanto ao `ffprobe` quanto ao `ffmpeg`.
   - O vídeo é copiado sem reencodificação (`-c:v copy`) e apenas o áudio é convertido para AAC (`-c:a aac`) quando necessário para garantir compatibilidade universal com ExoPlayer/Stremio/Nuvio.

2. **Saída (Add-on -> Player):**
   - **Modo Progressivo com Buffer Deslizante (`/remux`):** Suporta `HEAD`, `Accept-Ranges: bytes`, `200 OK` contínuo e `206 Partial Content` com janela deslizante em RAM (`BUFFER_MAX_BYTES`, padrão 16 MB) para atender requisições *chunked* sequenciais sem reiniciar o `ffmpeg`. Ao desconectar o cliente, o processo `ffmpeg` é encerrado (`SIGTERM` -> `SIGKILL`).
   - **Modo HLS Sob Demanda (`/hls/:token/playlist.m3u8`):** Gera uma playlist VOD virtual e remuxa cada segmento `.ts` de **10s** (configurável) sob demanda usando `-ss` + `-t` em ambas as URLs de origem. Permite *seek* instantâneo para qualquer minuto do filme no ExoPlayer/Nuvio/Stremio sem baixar o arquivo inteiro.

## Formatação dos streams no Stremio/Nuvio

A lista do Stremio/Nuvio é **só HLS** (o fMP4 progressivo não permite avançar/retroceder e foi removido das opções). Cada título mostra **apenas opções dubladas PT-BR validadas** — a release original continua sendo usada como fonte de vídeo, mas não aparece como opção separada. Se houver mais fontes dubladas, todas entram na lista (limite `MAX_DUB_PAIRS`, padrão 12).

```text
🔄 Dublado PT-BR · 65.7 GB + 850 MB          <- release com a faixa PT-BR validada
🎬 65.7 GB · The.Matrix.1999...-FGT.mkv
🔊 850 MB · Matrix.Dublado.PT-BR.mkv
⚙️ Áudio trocado · HLS (seek nativo)          <- modo (+ sync quando configurado)
```

- **Tamanho** vem de `behaviorHints.videoSize`; se não existir, é lido de `📦 24.5 GB` no título/descrição (ignorando `Mbps`).
- **Filename** vem de `behaviorHints.filename`, depois da última linha da descrição que parece um arquivo de mídia, e por fim do parâmetro `file`/basename da URL.
- Nomes muito longos são encurtados no meio, preservando o início e a extensão/grupo de release.
- A interface `/configure` mostra a mesma formatação na busca e nos pares salvos.

## Ranqueamento automático dos pares

Quando o add-on busca os streams no add-on de origem, ele monta os pares por pontuação:

- **Sincronia primeiro:** a fonte de áudio precisa ser o mesmo corte/edição do vídeo. Quando o add-on de origem informa a duração (`⏱️`), o add-on compara as durações e descarta fontes com diferença grande (ex.: 75s a mais). Sem duração, usa resolução, fonte (ATV/AMZN/BluRay) e grupo de release como proxy.
- **Grupos brasileiros:** os grupos do perfil Nuvio **BR Best Quality** (regras Sterzeck) são tratados como fonte de áudio. Eles não são escolhidos como vídeo quando existe um vídeo de outro grupo. Como áudio, ganham prioridade quando o corte é compatível e o tamanho é próximo; se existir um arquivo **menor com duração/edição compatível**, ele vence o grupo BR. A lista fica em `src/brazilianGroups.ts`.
- **Vídeo:** resolução (2160p > 1080p > 720p), fonte (REMUX > BluRay > WEB-DL > WEBRip), HDR e tamanho maior.
- **Áudio:** depois da sincronia, exige uma marca de dublagem/idioma (ou uma das palavras-chave configuradas) e prefere **1080p/720p com arquivo menor**, porque só a faixa de áudio é usada.
- **Validação da faixa dublada:** só vira opção a fonte com evidência real de PT-BR — idioma informado pelo add-on (`audioLanguages`, `languages`, `tags`, `🇧🇷`), keyword configurada (`dublado`, `pt-br`, `ptbr`, `portugues`, `brazilian`) ou grupo brasileiro da lista. `dual-audio` sozinho, idioma genérico ou PT-PT não bastam.
- **Combinação:** até **`MAX_DUB_PAIRS`** opções dubladas (padrão 12), ordenadas pela soma das notas. Não existem opções “originais sem dublagem”.
- Se houver um add-on secundário só de áudio, ele é usado como fonte de áudio e o ranking de vídeo vem do add-on principal.
- Streams sem evidência de dublagem PT-BR **nunca** são usados como áudio.
- **PT-BR x PT-PT:** o addon lê `behaviorHints.audioLanguages`, `languages`, `tags` e as bandeiras `🇧🇷`/`🇵🇹`. Quando as palavras-chave pedem português brasileiro, fontes PT-BR ganham prioridade e PT-PT é penalizado.
- **`dual` x `dual-*`:** `dual` sozinho só indica duas faixas e **não** garante PT-BR; `dual-audio` também não. Só sufixos com idioma/região (`dual-ptbr`, `dual-br`, `dual-pt`, `dual-dublado`) contam como evidência. A tag `languages`/`audioLanguages` do add-on tem prioridade sobre o nome do arquivo.
- **Keywords ruins:** uploaders/releases que costumam inserir propaganda no início (o que desalinha o áudio) são **removidos dos resultados** (tanto do papel de vídeo quanto de áudio, inclusive pares salvos/manuais), mesmo quando o termo aparece apenas na URL do debrid. A lista vem de `BAD_KEYWORDS` no `.env` (padrão: `luanharper,hditunes,dual-lat`) e é mesclada com o que estiver salvo no token; o campo do `/configure` também permite adicionar termos. Para incluir termos de propaganda, basta adicioná-los na mesma variável, separados por vírgula.
- **Release DUAL:** um arquivo `DUAL` com faixa PT-BR pode ser usado como vídeo **e** como fonte do áudio dublado (a faixa PT-BR é mapeada do mesmo arquivo). Sem evidência PT-BR, não é pareado consigo mesmo.
- **Faixa de áudio:** no playback, o addon sonda as faixas do arquivo de áudio e mapeia a melhor faixa PT-BR/português (evita commentary/audiodescrição e prefere PT-BR a PT-PT), em vez de usar cegamente `1:a:0`.

### Add-on secundário de áudio

- Configure a URL no `/configure`, clique em **Gerar URL do Add-on** e **reinstale** o manifesto. O token antigo não passa a incluir o novo add-on.
- O add-on secundário precisa retornar streams com `url` HTTP direta. Streams só com `infoHash`, `externalUrl` ou magnet são ignorados.
- Para conferir se ele está configurado e quantos streams diretos retornou:
  ```bash
  curl "https://swap.004123.xyz/<config>/api/diagnose?type=series&id=tt18224594:1:8"
  ```
  A resposta mostra `upstream`, `audioAddon` (`configured`, `host`, `directStreams`, `raw`) e os pares gerados. Em `raw` você vê quantos streams vieram no total e quantos eram `externalUrl`/`infoHash` (não utilizáveis).
- Se o secundário voltar vazio de forma transitória, o addon tenta uma segunda vez antes de cair no áudio do primário.

## Add-ons locais (LAN / Docker)

O add-on consulta o manifesto de origem **pelo servidor**, não pela TV. Isso significa que a TV não precisa alcançar o add-on de origem — basta o servidor alcançar. Exemplos usando o **AIOStreams**:

| Onde está o AIOStreams | URL a usar no `/configure` |
| --- | --- |
| Outro container na rede `proxy` | `http://aiostreams:3054/stremio/<uuid>/<senha>/manifest.json` |
| Processo no próprio host | `http://IP-DO-HOST:PORTA/stremio/<uuid>/<senha>/manifest.json` |
| Outro PC da LAN | `http://IP-DO-PC:PORTA/stremio/<uuid>/<senha>/manifest.json` |
| Público (HTTPS) | `https://seu-dominio.com/stremio/<uuid>/<senha>/manifest.json` |

Para add-ons locais em container, prefira o nome do serviço:

- AIOStreams: `http://aiostreams:3054/stremio/<uuid>/<senha>/manifest.json`

Para um add-on que roda como processo nativo no host, use o IP da LAN do servidor. `127.0.0.1`/`localhost` sempre aponta para dentro do container.

Para testar se o servidor alcança o add-on, use o botão **Testar conexão** no `/configure` ou:

```bash
curl "http://localhost:7004/api/test-addon?manifestUrl=http://aiostreams:3054/manifest.json"
```

**Vantagens do link local:** menor latência para buscar a lista de streams, não depende de DNS/Cloudflare/porta pública, e o token do add-on não sai da rede. **Limitações:** os links de mídia retornados pelo add-on continuam sendo os do debrid/CDN (HTTPS remoto) — o tráfego pesado não fica local; e o container não enxerga `127.0.0.1`/`localhost` do host (use o nome do container ou o IP da LAN).

## Desempenho (buffering, NPM e Cloudflare)

Para vídeo 4K, o caminho e o buffer da mídia importam mais que o caminho do manifesto:

- **Cloudflare Tunnel (padrão atual):** o manifesto e a mídia usam `PUBLIC_URL`/`STREAM_BASE_URL` no domínio do tunnel. O `cloudflared` roda com IPv4 forçado, `--retries 10` e QUIC; o container responde em `http://audioswap:7004`.
- **Alternativa direta:** se o tunnel estiver limitando a vazão, aponte `STREAM_BASE_URL` para um domínio direto do NPM. O NPM costuma ter menos overhead de borda. As URLs de `/remux` e `/hls` usam `STREAM_BASE_URL`; o manifesto e o `/configure` continuam em `PUBLIC_URL`.
- **No NPM**, mantenha buffering desligado:
  ```nginx
  proxy_buffering off;
  proxy_request_buffering off;
  proxy_cache off;
  proxy_max_temp_file_size 0;
  gzip off;
  tcp_nodelay on;
  ```
- **Segmentos de 10s:** cada requisição entrega 10s de reprodução (contra 6s antes), reduzindo a frequência com que o player pausa. O primeiro segmento demora um pouco mais para ficar pronto; com áudio local, o teste 1080p gerou um segmento de 10s em ~4–5s. Se a origem for muito lenta, use 8s.
- **Sincronia por keyframe:** como o vídeo é copiado sem reencode (`-c:v copy`), um `-ss` só consegue começar no keyframe anterior. O addon descobre esse keyframe com uma leitura curta do índice (`ffprobe -read_intervals`) e busca o áudio no mesmo ponto, para que vídeo e áudio comecem no mesmo frame em cada segmento. Antes, o áudio era buscado no ponto nominal do segmento e ficava alguns segundos à frente/atrás do vídeo logo após cada fronteira. Se o keyframe estiver a mais de um segmento de distância, o addon mantém o ponto nominal para não repetir conteúdo.
- **Cache de segmentos HLS:** segmentos gerados ficam em RAM (`HLS_SEGMENT_CACHE_BYTES`, 256 MB / 10 min). Se o player repetir o mesmo segmento após um stall ou seek, ele é servido na hora, sem reiniciar o `ffmpeg`.
- **Extração local de áudio:** a faixa PT-BR escolhida é extraída em background para um `.mka` em `data/audio-cache`. Enquanto extrai, os segmentos usam o áudio remoto; quando o arquivo fica pronto, passam a usar o áudio local (seek rápido e sem depender da origem de áudio a cada segmento). O cache tem TTL e limite de tamanho.
- **Cloudflare + segmentos lentos:** o addon envia os headers do segmento imediatamente. Sem isso, o Cloudflare devolvia 502 quando o `ffmpeg` demorava >15s para o primeiro byte. Se o player desistir, a geração continua em background e o próximo retry vem do cache.
- **Fallback 1080p:** quando os melhores vídeos são 4K, a lista inclui uma opção 1080p/720p mais leve. Se o add-on primário não tiver 1080p, ela pode vir do add-on secundário (ex.: AIOStreams), mantendo o áudio do secundário.
- **Fontes DMM/TorBox 4K:** alguns links demoram 10s+ para o primeiro segmento HLS. Se o player abortar, o addon continua gerando e cacheia o segmento; o retry fica instantâneo. Para evitar a espera inicial, use a opção 1080p.
- **Buffers recomendados para 4K:**
  ```env
  BUFFER_MAX_BYTES=67108864   # 64 MB por sessão
  SESSION_IDLE_MS=120000      # 2 min
  UPSTREAM_TIMEOUT_MS=30000   # debrid lento
  ```
  Com 16 MB, a janela deslizante pode descartar o byte 0 e forçar o `ffmpeg` a reiniciar em um seek.

## Segurança

- **Tokens assinados (HMAC):** as URLs de playback (`/remux`, `/hls`) e o token de configuração são assinados com `TOKEN_SECRET`. Tokens antigos/não assinados deixam de funcionar; regenere a URL no `/configure`.
- **Admin Token:** `/api/pairs`, `/api/test-addon`, `/api/upstream-streams`, `/api/sign-config` e `/api/diagnose` (raiz) exigem `X-Admin-Token` ou acesso via localhost. Cole o `ADMIN_TOKEN` no campo do `/configure`.
- **CORS restrito:** apenas manifesto, `/stream`, `/remux` e `/hls` aceitam CORS `*`. As APIs administrativas não aceitam CORS, evitando leitura de pares/tokens por sites de terceiros.
- **Headers de proxy:** somente `authorization`, `cookie`, `referer`, `user-agent`, `origin` e `x-*`, com limite de tamanho e sem CRLF/NUL. O `ffmpeg`/`ffprobe` usam `-protocol_whitelist` e `-format_whitelist`.
- **Rede privada:** `ALLOW_PRIVATE_NETWORK=true` libera add-ons locais/LAN. Com `false`, URLs privadas são bloqueadas nas APIs administrativas; o token assinado continua sendo a credencial do dono.
- **Logs:** URLs privadas são substituídas por `[url]` e `sessionKey` vira um hash curto; tokens de debrid não aparecem nos logs.
- **Limites:** `MAX_ACTIVE_SESSIONS` (16) e `MAX_FFMPEG_PROCESSES` (24) evitam esgotar CPU/RAM com sessões abertas.

## Modos de saída (a lista do Stremio usa apenas HLS)

| Opção | Como o player recebe | Seek | Compatibilidade | Custo no servidor |
| --- | --- | --- | --- | --- |
| **fMP4** (`/remux`) | MP4 fragmentado progressivo (`video/mp4`), um `ffmpeg` por sessão | **Sem seek arbitrário:** só progressivo do início. Ao pular, o player reinicia o `ffmpeg` | ExoPlayer, Nuvio e Web para reprodução sequencial | 1 processo + até `BUFFER_MAX_BYTES` em RAM por sessão |
| **HLS** (`/hls`) | Playlist VOD + segmentos `.ts` de **10s** | Nativo: o player pede só o segmento do minuto desejado | **Recomendado** para ExoPlayer/Nuvio/Stremio com seek | 1 `ffmpeg` curto por segmento + cache RAM (256 MB) |
| **MKV** (`/remux?format=mkv`) | Arquivo Matroska progressivo | Depende do player; `notWebReady` força player nativo | Ótimo em player nativo (Nuvio/VLC), ruim no Web | Igual ao fMP4 |
| **MPEG-TS** (`/remux?format=ts`) | TS progressivo | Depende do player | Muito ampla, porém sem compressão de contêiner | Igual ao fMP4 |

Resumo prático: a lista gerada para o Stremio/Nuvio tem **apenas HLS**, porque é o único modo com seek nativo. Os endpoints `/remux` (fMP4/MKV/TS) continuam existindo para uso direto/admin e diagnóstico, mas não aparecem mais como opções no player.

## Requisitos

- **Node.js** `>= 20` (ou Docker)
- **FFmpeg** e **FFprobe** no `PATH`

## Instalação e Execução Local

```bash
npm install
cp .env.example .env
npm run build
npm start
```

Para desenvolvimento com reload automático:
```bash
npm run dev
```

## Deploy com Docker

O add-on é um stack standalone com projeto e container `audioswap`, na rede `proxy`:

```bash
git clone https://github.com/viniciusss100/audioswap.git
cd audioswap
docker compose up -d --build
```

A URL pública fica em `PUBLIC_URL` no `.env` (ex.: `https://seu-dominio.com`).

O container responde na rede `proxy` pelo nome/alias `audioswap` (porta `7004`).

### Imagem pública (GHCR)

A imagem é publicada automaticamente pelo GitHub Actions para `linux/amd64` e `linux/arm64`:

```bash
docker pull ghcr.io/viniciusss100/audioswap:latest
```

Exemplo sem Compose (troque `PUBLIC_URL` pelo seu domínio):

```bash
docker run -d \
  --name audioswap \
  --restart unless-stopped \
  -p 7004:7004 \
  -e PUBLIC_URL=https://seu-dominio.com \
  -v "$PWD/data:/app/data" \
  ghcr.io/viniciusss100/audioswap:latest
```

No `docker-compose.yml`, a imagem publicada é `ghcr.io/${GHCR_OWNER:-viniciusss100}/audioswap:${IMAGE_TAG:-latest}`; `docker compose up -d --build` constrói e marca localmente com esse nome.

## Variáveis de Ambiente

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `PORT` | `7004` | Porta HTTP do servidor |
| `HOST` | `0.0.0.0` | Endereço de bind |
| `PUBLIC_URL` | `http://localhost:7004` | URL pública usada no manifesto e no `/configure` |
| `STREAM_BASE_URL` | _(vazio)_ | URL direta usada nas URLs de mídia (`/remux`, `/hls`). Se vazio, usa `PUBLIC_URL`. Use o domínio do NPM para evitar o buffering do Cloudflare Tunnel. |
| `TOKEN_SECRET` | _aleatório por processo_ | Segredo HMAC para tokens de playback/config. **Defina e mantenha** para as URLs sobreviverem a restarts. |
| `ADMIN_TOKEN` | _(vazio)_ | Token das APIs administrativas (`X-Admin-Token`). Vazio = somente localhost. |
| `ALLOW_PRIVATE_NETWORK` | `false` | Permite add-ons locais/LAN (`true` neste deploy). |
| `MAX_ACTIVE_SESSIONS` | `16` | Limite de sessões `/remux` simultâneas. |
| `MAX_FFMPEG_PROCESSES` | `24` | Limite de processos FFmpeg simultâneos. |
| `AUDIO_CACHE_DIR` | `./data/audio-cache` | Onde ficam os áudios extraídos (`.mka`). |
| `AUDIO_CACHE_MAX_BYTES` | `2147483648` | Limite total do cache de áudio (2 GB). |
| `AUDIO_CACHE_TTL_MS` | `21600000` | TTL do áudio extraído (6 h). |
| `MAX_AUDIO_EXTRACTIONS` | `2` | Extrações de áudio simultâneas. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `FFMPEG_PATH` | `ffmpeg` | Caminho do binário `ffmpeg` |
| `FFPROBE_PATH` | `ffprobe` | Caminho do binário `ffprobe` |
| `UPSTREAM_TIMEOUT_MS` | `15000` | Timeout de rede para URLs de origem (ms). Para debrid lento, use `30000`. |
| `SESSION_IDLE_MS` | `30000` | Tempo de inatividade antes de encerrar sessão Range. Para 4K, use `120000`. |
| `BUFFER_MAX_BYTES` | `16777216` | Tamanho máximo da janela em RAM por sessão (16 MB). Para 4K, use `67108864` (64 MB). |
| `HLS_SEGMENT_DURATION` | `10` | Duração de cada segmento HLS. 10–12 reduz pausas; 6–8 inicia mais rápido, mas o player pede segmentos com mais frequência. |
| `HLS_SEGMENT_CACHE_BYTES` | `268435456` | Cache em RAM dos segmentos HLS (256 MB). Evita regenerar o mesmo segmento em retries/seeks. |
| `HLS_SEGMENT_CACHE_TTL_MS` | `600000` | Tempo de vida de cada segmento no cache (10 min). |
| `DEFAULT_FORMAT` | `fmp4` | Contêiner do `/remux` direto; a lista do Stremio é sempre HLS |
| `DEFAULT_AUDIO_MODE` | `replace` | `replace`, `add` ou `add-keep-original` |
| `MAX_DUB_PAIRS` | `12` | Número máximo de opções dubladas PT-BR na lista |
| `BAD_KEYWORDS` | `luanharper,hditunes,dual-lat` | Uploaders/releases com propaganda ou sincronia ruim; separados por vírgula |

## Como Configurar e Testar

1. **Interface Web (`/configure`):**
   Acesse `http://localhost:7004/configure` (ou o domínio público), informe o **Admin Token** (`ADMIN_TOKEN` do `.env`) e preencha a URL do add-on de origem, o add-on secundário de áudio, as palavras-chave, o modo de áudio e o formato. As palavras-chave padrão são `dublado, pt-br, ptbr, portugues, brazilian`; as keywords ruins vêm de `BAD_KEYWORDS` (`luanharper,hditunes,dual-lat`) e ambas são editáveis.
   - Clique em **Gerar URL do Add-on** (a URL é assinada com HMAC) e em **Instalar no Stremio**, ou copie a URL do `/manifest.json` para o **Stremio**/**Nuvio**.
   - Sem o Admin Token, as APIs administrativas só funcionam via localhost.

2. **Uso Direto via Query Params (admin/localhost):**
   - Stream Stremio: `GET /stream/movie/tt0000000.json?videoUrl=...&audioUrl=...&audioMode=replace&format=fmp4`
   - Remux direto: `GET /remux?videoUrl=...&audioUrl=...&audioMode=replace&format=fmp4`
   - Diagnóstico das fontes (sem download completo): `GET /probe?videoUrl=...&audioUrl=...`
   - Diagnóstico do add-on primário + secundário e dos pares: `GET /<config>/api/diagnose?type=series&id=tt18224594:1:8`
   - Teste de conectividade com o add-on de origem: `GET /api/test-addon?manifestUrl=...`
   - URLs diretas com `videoUrl`/`audioUrl` exigem `X-Admin-Token` (ou localhost). O player usa tokens assinados, sem precisar do admin token.

3. **Teste rápido com `ffplay` / `curl`:**
```bash
curl -I -H "X-Admin-Token: $ADMIN_TOKEN" "http://localhost:7004/remux?videoUrl=https://...&audioUrl=https://..."
ffplay "http://localhost:7004/remux?urlDoTokenAssinado"
```

## Testes Automatizados

```bash
npm test
```
