import type { AudioMode, OutputFormat } from './config.js';

export interface StreamPairConfig {
  id?: string;
  videoUrl: string;
  audioUrl: string;
  audioMode: AudioMode;
  format: OutputFormat;
  audioOffsetMs: number;
  title?: string;
  videoFilename?: string;
  videoSize?: string;
  audioFilename?: string;
  audioSize?: string;
  videoHeaders?: Record<string, string>;
  audioHeaders?: Record<string, string>;
}

export interface AddonUserConfig {
  upstreamManifestUrl?: string;
  audioAddonManifestUrl?: string;
  audioKeywords?: string[];
  badKeywords?: string[];
  defaultAudioMode?: AudioMode;
  defaultFormat?: OutputFormat;
  defaultAudioOffsetMs?: number;
  maxPairs?: number;
  pairs?: StreamPairConfig[];
}

export interface ProbeResult {
  durationSeconds: number;
  formatName: string;
  videoCodec: string | null;
  audioCodec: string | null;
  hasVideo: boolean;
  hasAudio: boolean;
}

export interface StremioManifest {
  id: string;
  version: string;
  name: string;
  description: string;
  resources: string[];
  types: string[];
  catalogs: unknown[];
  idPrefixes?: string[];
  behaviorHints?: {
    configurable?: boolean;
    configurationRequired?: boolean;
  };
}

export interface StremioStream {
  name: string;
  title: string;
  url: string;
  behaviorHints?: {
    notWebReady?: boolean;
    bingeGroup?: string;
  };
}
