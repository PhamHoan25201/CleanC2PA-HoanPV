/**
 * Lossless C2PA (Content Credentials) & AI Metadata Scanner / Stripper
 * Supports JPEG, PNG, and WebP without re-encoding image pixels.
 */

const textDecoder = new TextDecoder('utf-8', { fatal: false });
const latin1Decoder = new TextDecoder('iso-8859-1', { fatal: false });

const AI_PATTERNS = [
  { key: 'C2PA / Content Credentials', regex: /c2pa|jumb|contentcredentials|c2ma|c2cl|c2cs|cai:/i },
  { key: 'IPTC DigitalSourceType (AI)', regex: /DigitalSourceType|trainedAlgorithmicMedia|compositeWithTrainedAlgorithmicMedia|algorithmicMedia/i },
  { key: 'Adobe Generative AI / Firefly', regex: /Generative\s*(Fill|Remove|Expand)|Adobe\s*Firefly|firefly|com\.adobe\.firefly/i },
  { key: 'OpenAI / ChatGPT', regex: /\bOpenAI\b|\bChatGPT\b|\bGPT-?4o\b|GPT\s*Image|DALL[·\- ]?E/i },
  { key: 'Google Gemini / Imagen', regex: /\bGemini\b|Google\s*AI|Made\s+with\s+Google\s+AI|\bImagen\b|\bSynthID\b/i },
  { key: 'AI Generation Prompt / Workflow', regex: /Stable\s*Diffusion|ComfyUI|Midjourney|Negative prompt:|Steps:\s*\d+/i }
];

function detectAIPatterns(text) {
  const matches = [];
  for (const p of AI_PATTERNS) {
    if (p.regex.test(text)) {
      matches.push(p.key);
    }
  }
  return matches;
}

function bytesToAscii(bytes, start, length) {
  return latin1Decoder.decode(bytes.subarray(start, start + length));
}

function bytesToUtf8(bytes, start, length) {
  return textDecoder.decode(bytes.subarray(start, start + length));
}

function concatUint8Arrays(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/**
 * Detect image format from magic bytes.
 * @param {Uint8Array} bytes
 * @returns {'jpeg' | 'png' | 'webp' | 'unknown'}
 */
export function detectFormat(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
    return 'jpeg';
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47 &&
    bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A
  ) {
    return 'png';
  }
  if (
    bytes.length >= 12 &&
    bytesToAscii(bytes, 0, 4) === 'RIFF' &&
    bytesToAscii(bytes, 8, 4) === 'WEBP'
  ) {
    return 'webp';
  }
  return 'unknown';
}

/**
 * Parse and optionally strip JPEG metadata segments losslessly.
 */
function processJpeg(bytes, mode = 'ai-only') {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const kept = [];
  const findings = [];
  const removedSegments = [];
  let hasExif = false;
  let hasIcc = false;
  let hasC2pa = false;
  let hasAiTags = false;

  // Keep SOI (FF D8)
  kept.push(bytes.subarray(0, 2));
  let pos = 2;

  while (pos < bytes.length) {
    // Skip any fill 0xFF bytes
    if (bytes[pos] !== 0xFF) {
      // Unexpected non-marker data; keep remaining to avoid corrupting file
      kept.push(bytes.subarray(pos));
      break;
    }

    const markerStart = pos;
    while (pos < bytes.length && bytes[pos] === 0xFF) {
      pos++;
    }
    if (pos >= bytes.length) break;

    const marker = bytes[pos++];

    // EOI (0xD9)
    if (marker === 0xD9) {
      kept.push(new Uint8Array([0xFF, 0xD9]));
      // Check if there is trailing data after EOI (some tools append JUMBF/C2PA after EOI)
      if (pos < bytes.length) {
        const trailing = bytes.subarray(pos);
        const trailingStr = bytesToAscii(trailing, 0, Math.min(trailing.length, 4096));
        const aiHits = detectAIPatterns(trailingStr);
        if (aiHits.length > 0 || mode === 'all') {
          if (aiHits.length > 0) {
            hasC2pa = true;
            hasAiTags = true;
            findings.push({
              segment: 'Trailing Data (sau EOI)',
              bytes: trailing.length,
              reasons: aiHits
            });
          }
          removedSegments.push({ segment: 'Trailing Data', bytes: trailing.length });
        } else {
          kept.push(trailing);
        }
      }
      break;
    }

    // Standalone markers without length
    if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7) || marker === 0xD8) {
      kept.push(bytes.subarray(markerStart, pos));
      continue;
    }

    if (pos + 2 > bytes.length) {
      kept.push(bytes.subarray(markerStart));
      break;
    }

    const segLength = view.getUint16(pos, false); // includes the 2 length bytes
    const segEnd = pos + segLength;
    if (segLength < 2 || segEnd > bytes.length) {
      kept.push(bytes.subarray(markerStart));
      break;
    }

    // SOS (Start of Scan): copy header + entropy-coded scan data until next non-stuffed marker
    if (marker === 0xDA) {
      let scanPos = segEnd;
      while (scanPos < bytes.length - 1) {
        if (bytes[scanPos] === 0xFF) {
          const next = bytes[scanPos + 1];
          if (next === 0x00 || (next >= 0xD0 && next <= 0xD7) || next === 0xFF) {
            scanPos += (next === 0xFF ? 1 : 2);
            continue;
          }
          break;
        }
        scanPos++;
      }
      kept.push(bytes.subarray(markerStart, scanPos));
      pos = scanPos;
      continue;
    }

    const payloadStart = pos + 2;
    const payloadLen = segLength - 2;
    const fullSeg = bytes.subarray(markerStart, segEnd);
    let shouldRemove = false;

    // APP11 (0xEB) - Primary location of C2PA / JUMBF in JPEG
    if (marker === 0xEB) {
      const sample = bytesToAscii(bytes, payloadStart, Math.min(payloadLen, 8192));
      const isJumbf = sample.startsWith('JP') || /jumb|c2pa|c2ma|c2cl|c2cs/i.test(sample);
      if (isJumbf) {
        hasC2pa = true;
        hasAiTags = true;
        findings.push({
          segment: 'APP11 (JUMBF / C2PA)',
          bytes: fullSeg.length,
          reasons: ['C2PA / Content Credentials']
        });
        shouldRemove = true;
      } else if (mode === 'all') {
        shouldRemove = true;
      }
    }
    // APP1 (0xE1) - EXIF or XMP
    else if (marker === 0xE1) {
      const header = bytesToAscii(bytes, payloadStart, Math.min(payloadLen, 40));
      if (header.startsWith('Exif\0\0')) {
        hasExif = true;
        if (mode === 'all') {
          shouldRemove = true;
        }
      } else if (
        header.startsWith('http://ns.adobe.com/xap/1.0/\0') ||
        header.startsWith('http://ns.adobe.com/xmp/extension/\0')
      ) {
        const xmpText = bytesToUtf8(bytes, payloadStart, payloadLen);
        const aiHits = detectAIPatterns(xmpText);
        if (aiHits.length > 0) {
          hasAiTags = true;
          if (aiHits.some((r) => r.includes('C2PA'))) hasC2pa = true;
          findings.push({
            segment: header.includes('extension') ? 'APP1 (Extended XMP)' : 'APP1 (Adobe XMP)',
            bytes: fullSeg.length,
            reasons: aiHits
          });
          shouldRemove = true;
        } else if (mode === 'all') {
          shouldRemove = true;
        }
      } else if (mode === 'all') {
        shouldRemove = true;
      }
    }
    // APP2 (0xE2) - ICC Color Profile (always keep!)
    else if (marker === 0xE2) {
      const header = bytesToAscii(bytes, payloadStart, Math.min(payloadLen, 16));
      if (header.startsWith('ICC_PROFILE\0')) {
        hasIcc = true;
      }
    }
    // APP13 (0xED) - Photoshop IRB / IPTC
    else if (marker === 0xED) {
      const text = bytesToUtf8(bytes, payloadStart, Math.min(payloadLen, 16384));
      const aiHits = detectAIPatterns(text);
      if (aiHits.length > 0) {
        hasAiTags = true;
        findings.push({
          segment: 'APP13 (Photoshop / IPTC)',
          bytes: fullSeg.length,
          reasons: aiHits
        });
        shouldRemove = true;
      } else if (mode === 'all') {
        shouldRemove = true;
      }
    }
    // APP12 (0xEC), COM (0xFE)
    else if (marker === 0xEC || marker === 0xFE) {
      const text = bytesToUtf8(bytes, payloadStart, Math.min(payloadLen, 8192));
      const aiHits = detectAIPatterns(text);
      if (aiHits.length > 0) {
        hasAiTags = true;
        findings.push({
          segment: marker === 0xFE ? 'COM (Comment)' : 'APP12',
          bytes: fullSeg.length,
          reasons: aiHits
        });
        shouldRemove = true;
      } else if (mode === 'all') {
        shouldRemove = true;
      }
    }

    if (shouldRemove) {
      removedSegments.push({
        segment: `0xFF${marker.toString(16).toUpperCase().padStart(2, '0')}`,
        bytes: fullSeg.length
      });
    } else {
      kept.push(fullSeg);
    }

    pos = segEnd;
  }

  const output = concatUint8Arrays(kept);
  return {
    format: 'jpeg',
    output,
    originalSize: bytes.length,
    cleanedSize: output.length,
    bytesRemoved: bytes.length - output.length,
    hasC2pa,
    hasAiTags,
    hasExif,
    hasIcc,
    findings,
    removedSegments
  };
}

/**
 * Parse and optionally strip PNG metadata chunks losslessly.
 */
function processPng(bytes, mode = 'ai-only') {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const kept = [bytes.subarray(0, 8)]; // PNG signature
  const findings = [];
  const removedSegments = [];
  let hasExif = false;
  let hasIcc = false;
  let hasC2pa = false;
  let hasAiTags = false;

  let pos = 8;
  while (pos + 12 <= bytes.length) {
    const length = view.getUint32(pos, false);
    const type = bytesToAscii(bytes, pos + 4, 4);
    const chunkEnd = pos + 12 + length;

    if (chunkEnd > bytes.length) {
      kept.push(bytes.subarray(pos));
      break;
    }

    const fullChunk = bytes.subarray(pos, chunkEnd);
    const payloadStart = pos + 8;
    let shouldRemove = false;

    if (type === 'caBX') {
      // Official C2PA JUMBF chunk in PNG
      hasC2pa = true;
      hasAiTags = true;
      findings.push({
        segment: 'Chunk caBX (C2PA / JUMBF)',
        bytes: fullChunk.length,
        reasons: ['C2PA / Content Credentials']
      });
      shouldRemove = true;
    } else if (type === 'iCCP' || type === 'sRGB') {
      hasIcc = true;
    } else if (type === 'eXIf') {
      hasExif = true;
      if (mode === 'all') {
        shouldRemove = true;
      }
    } else if (type === 'iTXt' || type === 'tEXt' || type === 'zTXt') {
      const text = bytesToUtf8(bytes, payloadStart, Math.min(length, 32768));
      const aiHits = detectAIPatterns(text);
      const isAiPromptChunk = /^(parameters|prompt|workflow|Description|XML:com\.adobe\.xmp)\0/i.test(text);
      if (aiHits.length > 0 || (isAiPromptChunk && /xmp|parameters|prompt|workflow/i.test(text.slice(0, 30)))) {
        const reasons = aiHits.length > 0 ? aiHits : ['AI / Adobe XMP Metadata Chunk'];
        hasAiTags = true;
        if (reasons.some((r) => r.includes('C2PA'))) hasC2pa = true;
        findings.push({
          segment: `Chunk ${type}`,
          bytes: fullChunk.length,
          reasons
        });
        shouldRemove = true;
      } else if (mode === 'all') {
        shouldRemove = true;
      }
    } else if (type === 'tIME' && mode === 'all') {
      shouldRemove = true;
    }

    if (shouldRemove) {
      removedSegments.push({ segment: type, bytes: fullChunk.length });
    } else {
      kept.push(fullChunk);
    }

    pos = chunkEnd;
    if (type === 'IEND') break;
  }

  const output = concatUint8Arrays(kept);
  return {
    format: 'png',
    output,
    originalSize: bytes.length,
    cleanedSize: output.length,
    bytesRemoved: bytes.length - output.length,
    hasC2pa,
    hasAiTags,
    hasExif,
    hasIcc,
    findings,
    removedSegments
  };
}

/**
 * Parse and optionally strip WebP RIFF chunks losslessly, updating RIFF size & VP8X flags.
 */
function processWebp(bytes, mode = 'ai-only') {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks = [];
  const findings = [];
  const removedSegments = [];
  let hasExif = false;
  let hasIcc = false;
  let hasC2pa = false;
  let hasAiTags = false;
  let removedXmp = false;
  let removedExif = false;

  let pos = 12; // Skip 'RIFF' + size + 'WEBP'
  while (pos + 8 <= bytes.length) {
    const fourCC = bytesToAscii(bytes, pos, 4);
    const chunkSize = view.getUint32(pos + 4, true);
    const paddedSize = chunkSize + (chunkSize % 2);
    const chunkEnd = Math.min(bytes.length, pos + 8 + paddedSize);
    const fullChunk = bytes.subarray(pos, chunkEnd);
    const payloadStart = pos + 8;

    let shouldRemove = false;

    if (fourCC === 'C2PA' || fourCC === 'JUMB') {
      hasC2pa = true;
      hasAiTags = true;
      findings.push({
        segment: `Chunk ${fourCC} (C2PA / JUMBF)`,
        bytes: fullChunk.length,
        reasons: ['C2PA / Content Credentials']
      });
      shouldRemove = true;
    } else if (fourCC === 'ICCP') {
      hasIcc = true;
    } else if (fourCC === 'EXIF') {
      hasExif = true;
      if (mode === 'all') {
        shouldRemove = true;
        removedExif = true;
      }
    } else if (fourCC === 'XMP ') {
      const text = bytesToUtf8(bytes, payloadStart, Math.min(chunkSize, 32768));
      const aiHits = detectAIPatterns(text);
      if (aiHits.length > 0) {
        hasAiTags = true;
        if (aiHits.some((r) => r.includes('C2PA'))) hasC2pa = true;
        findings.push({
          segment: 'Chunk XMP (Adobe XMP)',
          bytes: fullChunk.length,
          reasons: aiHits
        });
        shouldRemove = true;
        removedXmp = true;
      } else if (mode === 'all') {
        shouldRemove = true;
        removedXmp = true;
      }
    }

    if (shouldRemove) {
      removedSegments.push({ segment: fourCC, bytes: fullChunk.length });
    } else {
      chunks.push({ fourCC, data: new Uint8Array(fullChunk) });
    }

    pos = chunkEnd;
  }

  // Update VP8X flags if XMP or EXIF was removed
  for (const c of chunks) {
    if (c.fourCC === 'VP8X' && c.data.length >= 12) {
      let flags = c.data[8];
      if (removedXmp) flags &= ~0x04;
      if (removedExif) flags &= ~0x08;
      c.data[8] = flags;
    }
  }

  let bodySize = 4; // 'WEBP'
  for (const c of chunks) bodySize += c.data.length;

  const header = new Uint8Array(12);
  header.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  new DataView(header.buffer).setUint32(4, bodySize, true);
  header.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP

  const output = concatUint8Arrays([header, ...chunks.map((c) => c.data)]);
  return {
    format: 'webp',
    output,
    originalSize: bytes.length,
    cleanedSize: output.length,
    bytesRemoved: bytes.length - output.length,
    hasC2pa,
    hasAiTags,
    hasExif,
    hasIcc,
    findings,
    removedSegments
  };
}

/**
 * Scan and strip metadata from an image ArrayBuffer/Uint8Array.
 * @param {ArrayBuffer|Uint8Array} input
 * @param {'ai-only' | 'all'} mode
 */
export function stripImageMetadata(input, mode = 'ai-only') {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const format = detectFormat(bytes);

  if (format === 'jpeg') return processJpeg(bytes, mode);
  if (format === 'png') return processPng(bytes, mode);
  if (format === 'webp') return processWebp(bytes, mode);

  return {
    format: 'unknown',
    output: bytes,
    originalSize: bytes.length,
    cleanedSize: bytes.length,
    bytesRemoved: 0,
    hasC2pa: false,
    hasAiTags: false,
    hasExif: false,
    hasIcc: false,
    findings: [],
    removedSegments: [],
    unsupported: true
  };
}

/**
 * Inspect metadata without modifying the file (uses ai-only scan).
 */
export function inspectImageMetadata(input) {
  const res = stripImageMetadata(input, 'ai-only');
  return {
    format: res.format,
    originalSize: res.originalSize,
    hasC2pa: res.hasC2pa,
    hasAiTags: res.hasAiTags,
    hasExif: res.hasExif,
    hasIcc: res.hasIcc,
    findings: res.findings,
    unsupported: Boolean(res.unsupported)
  };
}
