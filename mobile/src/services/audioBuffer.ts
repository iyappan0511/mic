import {NativeModules, Platform} from 'react-native';

export interface BufferedSegment {
  fileName: string;
  base64: string;
  durationMs?: number;
  createdAt: number;
  sizeBytes: number;
}

interface AudioBufferNativeModule {
  startBuffering(): Promise<boolean>;
  stopBuffering(): Promise<BufferedSegment | null>;
  listBufferedSegments(): Promise<BufferedSegment[]>;
  deleteBufferedSegment(fileName: string): Promise<boolean>;
  clearBufferedSegments(): Promise<boolean>;
  playBufferedBase64(base64: string): Promise<boolean>;
  stopBufferedPlayback(): Promise<boolean>;
}

function native(): AudioBufferNativeModule | undefined {
  if (Platform.OS !== 'android') return undefined;
  return NativeModules.AudioBufferModule as AudioBufferNativeModule | undefined;
}

export async function startAudioBuffering(): Promise<boolean> {
  const mod = native();
  if (!mod?.startBuffering) return false;
  try {
    return (await mod.startBuffering()) === true;
  } catch {
    return false;
  }
}

export async function stopAudioBuffering(): Promise<BufferedSegment | null> {
  const mod = native();
  if (!mod?.stopBuffering) return null;
  try {
    return (await mod.stopBuffering()) ?? null;
  } catch {
    return null;
  }
}

export async function listBufferedSegments(): Promise<BufferedSegment[]> {
  const mod = native();
  if (!mod?.listBufferedSegments) return [];
  try {
    const list = await mod.listBufferedSegments();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export async function deleteBufferedSegment(fileName: string): Promise<void> {
  const mod = native();
  if (!mod?.deleteBufferedSegment) return;
  try {
    await mod.deleteBufferedSegment(fileName);
  } catch {
    // ignore
  }
}

export async function clearBufferedSegments(): Promise<void> {
  const mod = native();
  if (!mod?.clearBufferedSegments) return;
  try {
    await mod.clearBufferedSegments();
  } catch {
    // ignore
  }
}

export async function playBufferedAudio(base64: string): Promise<boolean> {
  const mod = native();
  if (!mod?.playBufferedBase64 || !base64) return false;
  try {
    return (await mod.playBufferedBase64(base64)) === true;
  } catch {
    return false;
  }
}

export async function stopBufferedPlayback(): Promise<void> {
  const mod = native();
  if (!mod?.stopBufferedPlayback) return;
  try {
    await mod.stopBufferedPlayback();
  } catch {
    // ignore
  }
}
