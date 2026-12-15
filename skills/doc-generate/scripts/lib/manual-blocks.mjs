const START_MARKER_RE = /^<!--\s*doc-contract:manual:start(?::([a-zA-Z0-9._-]+))?\s*-->$/;
const END_MARKER_RE = /^<!--\s*doc-contract:manual:end(?::([a-zA-Z0-9._-]+))?\s*-->$/;
const FENCE_RE = /^(\s*)(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;

function stripFootnoteSuffix(headingText) {
  return headingText.replace(/\s+\[\^[a-zA-Z0-9_-]+\]\s*$/, '').trim();
}

function updateFenceState(line, fenceState) {
  const m = line.match(FENCE_RE);
  if (!m) return fenceState;
  const ticks = m[2];
  const char = ticks[0];
  const len = ticks.length;
  const info = m[3].trim();

  if (!fenceState) {
    return { char, len };
  }
  if (char === fenceState.char && len >= fenceState.len && info === '') {
    return null;
  }
  return fenceState;
}

/**
 * Extracts complete manual blocks (`<!-- doc-contract:manual:start[:name] -->` ...
 * `<!-- doc-contract:manual:end[:name] -->`) grouped by `instance_id`.
 */
export function extractManualBlocksForInstances(markdownText, orderedInstances) {
  const result = new Map();
  if (typeof markdownText !== 'string' || !markdownText.trim() || !Array.isArray(orderedInstances)) {
    return result;
  }

  const lines = markdownText.split(/\r?\n/);
  let fenceState = null;
  let searchIdx = 0;
  let activeInst = null;
  let activeBlock = null;

  const findNextMatchingInstance = (level, headingText) => {
    const cleanText = stripFootnoteSuffix(headingText);
    for (let i = searchIdx; i < orderedInstances.length; i += 1) {
      const cand = orderedInstances[i];
      if (cand.level === level && cand.heading.trim() === cleanText) {
        return { index: i, inst: cand };
      }
    }
    return null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    if (activeBlock) {
      activeBlock.lines.push(line);
      fenceState = updateFenceState(line, fenceState);
      if (!fenceState) {
        const endMatch = trimmed.match(END_MARKER_RE);
        if (endMatch) {
          const endName = endMatch[1] || null;
          if (endName === activeBlock.name) {
            if (activeInst && activeInst.allow_manual_blocks) {
              const list = result.get(activeInst.instance_id) || [];
              list.push({
                name: activeBlock.name,
                raw: activeBlock.lines.join('\n'),
              });
              result.set(activeInst.instance_id, list);
            }
            activeBlock = null;
          }
        }
      }
      continue;
    }

    const nextFence = updateFenceState(line, fenceState);
    if (nextFence !== fenceState) {
      fenceState = nextFence;
      continue;
    }
    if (fenceState) continue;

    // Provenance footnote separator ends active section
    if (trimmed === '---' && i + 1 < lines.length) {
      const rest = lines.slice(i + 1).join('\n');
      if (/\[\^[a-zA-Z0-9_-]+\]:/.test(rest)) {
        activeInst = null;
        continue;
      }
    }

    const hMatch = line.match(HEADING_RE);
    if (hMatch) {
      const hLevel = hMatch[1].length;
      const hText = hMatch[2].trim();

      if (hLevel === 1) {
        activeInst = null;
        continue;
      }

      const matched = findNextMatchingInstance(hLevel, hText);
      if (matched) {
        activeInst = matched.inst;
        searchIdx = matched.index + 1;
        continue;
      }

      // Deeper subheadings inside the active section keep the active section open
      if (activeInst && hLevel > activeInst.level) {
        continue;
      }

      if (activeInst && hLevel <= activeInst.level) {
        activeInst = null;
      }
      continue;
    }

    if (activeInst && activeInst.allow_manual_blocks) {
      const startMatch = trimmed.match(START_MARKER_RE);
      if (startMatch) {
        activeBlock = {
          name: startMatch[1] || null,
          lines: [line],
        };
      }
    }
  }

  return result;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Preserves existing manual blocks inside a section's Markdown content without duplicating them,
 * maintaining their original order.
 */
export function mergeManualBlocks(content, existingBlocks) {
  const base = typeof content === 'string' ? content.trimEnd() : '';
  if (!Array.isArray(existingBlocks) || existingBlocks.length === 0) {
    return base;
  }

  let out = base;
  const unnamedRe =
    /<!--\s*doc-contract:manual:start\s*-->([\s\S]*?)<!--\s*doc-contract:manual:end\s*-->/g;
  let unnamedMatched = 0;

  for (const block of existingBlocks) {
    if (block.name) {
      const startRe = new RegExp(
        `<!--\\s*doc-contract:manual:start:${escapeRegExp(block.name)}\\s*-->([\\s\\S]*?)<!--\\s*doc-contract:manual:end:${escapeRegExp(block.name)}\\s*-->`
      );
      const match = out.match(startRe);
      if (match) {
        if (!match[1].trim()) {
          out = out.replace(startRe, block.raw);
        }
      } else {
        out = out ? `${out}\n\n${block.raw}` : block.raw;
      }
    } else {
      const presentMatches = [...out.matchAll(unnamedRe)];
      if (unnamedMatched < presentMatches.length) {
        let seen = 0;
        out = out.replace(unnamedRe, (full, inner) => {
          const isTarget = seen === unnamedMatched;
          seen += 1;
          if (isTarget && !inner.trim()) {
            return block.raw;
          }
          return full;
        });
        unnamedMatched += 1;
      } else {
        out = out ? `${out}\n\n${block.raw}` : block.raw;
        unnamedMatched += 1;
      }
    }
  }

  return out;
}
