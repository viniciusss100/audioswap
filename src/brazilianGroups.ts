// Release groups from the Nuvio "BR Best Quality" profile (Sterzeck rules).
// These are treated as Brazilian audio sources: never the first source (video)
// when a non-Brazilian video is available, and boosted as the second source (audio).
// Source: Nuvio stream-ranking profile "BR Best Quality".
const BRAZILIAN_GROUPS: readonly string[] = [
  '100real', '3lton', '3n10', '7sprite7', 'aboutfansub', 'absolutefansub', 'aconduta', 'acre',
  'adamantium', 'adn', 'adweb', 'ae', 'aenianos', 'afla', 'agaman', 'akogarefansub',
  'aldrin', 'alfahd', 'amantedoharpia', 'amax', 'amf', 'anbient', 'andersondj', 'andrehsa',
  'andy', 'animefuture', 'animegods', 'animenoreppuu', 'animensk', 'animep2p', 'animeplanet', 'animercosul',
  'animesplus', 'animestc', 'animetht', 'animetracker', 'anipakku', 'anitsu', 'anjinhodj', 'anonimo',
  'anonymous07', 'anplt', 'antr', 'armandex', 'artgenone', 'artin', 'asc', 'asw',
  'asy', 'avalonfansub', 'avidown', 'avidownfansub', 'awh', 'ayafansub', 'azvd', 'azx',
  'b1guuuu', 'b2s', 'bacate', 'bad', 'baixarfilmestorrent', 'bakarayo', 'bakarayofansub', 'baked',
  'bakuhatsu', 'barazoku', 'barbosa96', 'barrichello', 'bdc', 'bdsubs', 'benthemen', 'berto',
  'bft', 'big', 'bioma', 'biomallard', 'bipolar', 'bjshare', 'black007', 'bloodyfansub',
  'bludv', 'blueam', 'blurayht', 'bnd', 'botecofansub', 'brasiltracker', 'brazukas', 'brf',
  'brhd', 'brsociety', 'bruthaisfansub', 'bs', 'bt123', 'btrsubs', 'byjames', 'byoutou',
  'bytontom', 'c0ral', 'c3po', 'c76', 'caa', 'cachorroloko', 'cansub', 'capybarabr',
  'cartoonnow', 'cbr', 'cdasubs', 'cncerfansub', 'comando', 'coringa', 'cory', 'coys',
  'curvamorbach', 'cyb3rrunn3r', 'cypher', 'cza', 'dalmaciojr', 'darkdream', 'darkmahou', 'databasesub',
  'dbbr', 'dede', 'deffcon', 'dinrolin', 'dks', 'dm', 'dmtivd', 'doden',
  'domlara', 'dovi', 'drabr', 'dragonseven', 'dragsterps', 'e2', 'e2fansub', 'eck',
  'ecnfansub', 'elm4g0', 'ember', 'emmid', 'encorebr', 'enio', 'erairaws', 'eri',
  'esir', 'estagiario', 'eternalanimes', 'eupho', 'extr3muss', 'fabr', 'fal', 'falcaonegro',
  'fantasma223', 'fdx', 'fergus', 'ff', 'ffgf', 'fg4ll4rd0', 'fido', 'filehd',
  'filmestorrent', 'florix', 'fly', 'fnixfansub', 'foxx', 'franceira', 'franzopl', 'freddiegellar',
  'freedomhd', 'frncr', 'fuckillfansub', 'g3m', 'g4ris', 'gaiafansub', 'galego', 'gandax',
  'ghb', 'ghk', 'ghsfansub', 'ghstbny', 'gmn', 'goat', 'gong', 'goodmonster',
  'gooz', 'got', 'gris', 'grupokirinashi', 'gueira', 'gur', 'h0ll0w', 'hacchifansub',
  'hanaencode', 'harderfansub', 'hayaisubs', 'hcbg', 'hdclub', 'heavenfansub', 'heijinbr', 'hf',
  'highvoltage', 'hihanfansub', 'hiramekifansub', 'hnkfansubs', 'hokkaido', 'hometheater', 'hontoufansub', 'iceblue',
  'ichibanfansub', 'ifpd', 'incfansub', 'infinite', 'infinitefansub', 'infiniteowari', 'insinuendo', 'inss',
  'inuyashadowns', 'isekaisubs', 'ivereste', 'izards', 'jainkai', 'jairo', 'jb88', 'jeffe',
  'jefspfc', 'jhonatan28', 'jk', 'joekerr', 'joker', 'jr', 'judas', 'jus',
  'kalax', 'kallango', 'kaminari', 'kanshinfansub', 'katawaredoki', 'kawaiiotome', 'kazoku', 'khezu',
  'kiisscansubs', 'kintoun', 'kirafansub', 'kirinashi', 'kiyoterufansub', 'knk', 'knkfansub', 'koisurufansub',
  'konohasannins', 'kouyoufansub', 'kuchu', 'kuraiken', 'kure', 'kyunfansub', 'la', 'lactato',
  'lakefansub', 'lannister', 'lapumia', 'lapumiateam', 'lazers', 'lcd', 'lendker', 'leonhart',
  'leovoorhees', 'leva', 'levaculik', 'ligadosul', 'lissbean', 'lmb', 'loboghost', 'lon',
  'lostwoodssub', 'lotkfansuber', 'ltda', 'luanharada', 'lucano22', 'lukas', 'lws', 'machado98',
  'madfansub', 'madruga', 'maf', 'makingoff', 'marinaldomax', 'master', 'masterkivat', 'mattmurdock',
  'max78', 'mdan', 'mdg', 'med', 'megafilmes', 'memoriadatv', 'mersenne', 'mico',
  'micolecaodublado', 'minato', 'mlh', 'mms', 'moikano', 'mont', 'morningspeed', 'moshimoshi',
  'mpira', 'mrhulk', 'mundodoshoujo', 'n3g4n', 'naf', 'neophitus', 'netope', 'newzect',
  'nex', 'nexelsubs', 'nima4k', 'ningu3m', 'nitrato', 'nlibra', 'nodlabs', 'nosferato',
  'nous3r', 'ntz', 'nukmasta', 'oarton27', 'of', 'ohkara', 'olympus', 'omda',
  'onepieceex', 'onmitsufansubs', 'oscarniemeyer', 'otakusfans', 'owarifansub', 'owf', 'owl', 'pafansub',
  'palato', 'paodequeijo', 'parade', 'pch', 'pd', 'petter', 'pia', 'piracicaba97',
  'piratadigital', 'plushd', 'pobreflix', 'potatin', 'princeputt20', 'professorx', 'proxyfansub', 'psf',
  'punch', 'punchfansub', 'qubeleyfansubs', 'quickio', 'rarbr', 'redecanais', 'resu', 'ricksd',
  'ricksz', 'riichifansub', 'riper', 'rk', 'rmb', 'ro455', 'robson2015', 'ryoranfansub',
  'ryujisubs', 'ryuuseifansubs', 's74ll10n', 'sacerdoti', 'saikoubr', 'sakuraifansub', 'samaritano', 'sambiquira',
  'sammahel', 'santhiago', 'sblept', 'sbtmaskarado', 'scafansub', 'seele', 'seicher', 'seisenshifansubs',
  'semtorrent', 'sh3lby', 'sh4down', 'shaka', 'shakaifansub', 'shakaw', 'shelby', 'sheriff',
  'sherlock', 'shinkafansub', 'shinkaifansub', 'shinonome', 'sigla', 'silexfansubs', 'siniztruth', 'siz3d',
  'smurf', 'sobreanimes', 'societyguild', 'spaghettimancer', 'spartacusbr', 'speedbr', 'sphynx', 'spiido',
  'starckfilmes', 'startfansub', 'stf', 'stnl', 'subsplease', 'substiputo', 'subtnt', 'subvision',
  'subvisionkalling', 'sukinime', 'superflix', 'supersize', 'syncteam', 'tadaimafansub', 'taichi', 'taikutsukun',
  'tars', 'tbf', 'tdf', 'telaquente', 'tenroufansub', 'testkun', 'texwiller', 'thecs',
  'thepiratefilmes', 'thr', 'thyrso10', 'tijuco', 'titans', 'tmp', 'tnnac', 'tnt',
  'tokar86a', 'tomate', 'tombdoc', 'tontom', 'toonshub', 'torrentdosfilmes', 'tossato', 'tpf',
  'treecher', 'trinisete', 'troidex', 'tsundereraws', 'tsuntsun', 'ttz', 'tunanut', 'tupac',
  'uniotaku', 'unknown96', 'upd', 'v99', 'vacalouca', 'valarfansub', 'varyg', 'vict0r',
  'vietnam', 'vizer', 'vnlls', 'void', 'wakanfansub', 'warhd', 'wastaken', 'wasureta',
  'webrogue', 'weguer', 'witchhunter', 'wolverdon', 'worldfansub', 'wtv', 'wyrm', 'xar',
  'xbmingame', 'xerifewoody', 'xerifewoodypride', 'xiquexique', 'xprince00', 'xsportsfansub', 'yamistudio', 'yatogam1',
  'yeezus', 'yfla', 'yusukefla', 'zamba', 'zbr', 'zdc', 'zettaibr', 'zimablue',
  'zmg', 'znm',
];

const BRAZILIAN_GROUP_SET = new Set(BRAZILIAN_GROUPS);

export function normalizeReleaseGroup(value: string | undefined): string {
  if (!value) return '';
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function isBrazilianReleaseGroup(value: string | undefined): boolean {
  const normalized = normalizeReleaseGroup(value);
  return normalized.length > 0 && BRAZILIAN_GROUP_SET.has(normalized);
}

export const BRAZILIAN_RELEASE_GROUP_COUNT = BRAZILIAN_GROUPS.length;
