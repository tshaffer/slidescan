/**
 * Advisory image measures, computed on the deskewed slide crop. They inform
 * suggestions and flags only: nothing is ever rejected because of them.
 */

export interface QualityMeasures {
  meanLuma: number; // 0–255
  contrast: number; // standard deviation of luma
  saturation: number; // mean HSV saturation, 0–1 (low may mean faded)
  sharpness: number; // variance of the Laplacian on luma
  clippedShadowsPct: number; // luma ≤ 4
  clippedHighlightsPct: number; // luma ≥ 251
}

export function measureQuality(rgb: Uint8Array | Buffer, width: number, height: number): QualityMeasures {
  const count = width * height;
  const luma = new Float32Array(count);
  let sum = 0;
  let sumSq = 0;
  let saturationSum = 0;
  let shadows = 0;
  let highlights = 0;
  for (let i = 0; i < count; i++) {
    const r = rgb[i * 3]!;
    const g = rgb[i * 3 + 1]!;
    const b = rgb[i * 3 + 2]!;
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    luma[i] = y;
    sum += y;
    sumSq += y * y;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    saturationSum += max === 0 ? 0 : (max - min) / max;
    if (y <= 4) shadows++;
    if (y >= 251) highlights++;
  }
  const meanLuma = sum / count;

  let lapSum = 0;
  let lapSumSq = 0;
  let lapCount = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const v = luma[i - 1]! + luma[i + 1]! + luma[i - width]! + luma[i + width]! - 4 * luma[i]!;
      lapSum += v;
      lapSumSq += v * v;
      lapCount++;
    }
  }
  const lapMean = lapCount ? lapSum / lapCount : 0;

  return {
    meanLuma,
    contrast: Math.sqrt(Math.max(0, sumSq / count - meanLuma * meanLuma)),
    saturation: saturationSum / count,
    sharpness: lapCount ? lapSumSq / lapCount - lapMean * lapMean : 0,
    clippedShadowsPct: (100 * shadows) / count,
    clippedHighlightsPct: (100 * highlights) / count
  };
}
