export declare function base64ToBytes(b64: string): Uint8Array;
export declare function inflate(bytes: Uint8Array, startPos?: number): Uint8Array;
export declare function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array };
export declare function sampleFromRgba(
  img: { width: number; height: number; rgba: Uint8Array },
  prev: number[] | null,
  mirror: boolean,
): { sample: Record<string, number | boolean>; prev: number[] };
export declare function sampleFromPngBase64(
  b64: string,
  prev: number[] | null,
  mirror: boolean,
): { sample: Record<string, number | boolean>; prev: number[] };
