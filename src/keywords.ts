/**
 * Default keyword lists shared by the config loader, ranking and tests.
 *
 * `DEFAULT_BAD_KEYWORDS` are uploaders/releases known to inject an ad at the
 * start (which shifts the audio timeline) or to be otherwise unsafe to sync.
 * They can be overridden with the `BAD_KEYWORDS` environment variable.
 */
export const DEFAULT_AUDIO_KEYWORDS = [
  'dublado',
  'pt-br',
  'ptbr',
  'portugues',
  'brazilian',
];

export const DEFAULT_BAD_KEYWORDS = ['luanharper', 'hditunes', 'dual-lat'];
