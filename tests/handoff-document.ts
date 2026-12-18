// Every docs/HANDOFF-*.md hands the plugin's skills a contract, and its guard reads it section by
// section: a section opens after the line carrying its marker and runs to the next "## " heading
// outside an example. An example is a CommonMark fenced block, so a block of four backticks can hold
// an example that carries ordinary fences and "## " lines of its own (a phase file's "## Tasks").

const SECTION_HEADING_PREFIX = "## ";
const OPENING_FENCE = /^(`{3,})[^`]*$/;
const CLOSING_FENCE = /^(`{3,})\s*$/;

export function sectionLines(document: string, marker: string): string[] {
  const lines = document.split("\n");
  const start = lines.findIndex((line) => line.includes(marker));
  if (start === -1) {
    throw new Error(`the handoff document has no ${marker} section`);
  }
  const section = lines.slice(start + 1);
  let openFence: number | null = null;
  for (const [index, line] of section.entries()) {
    if (openFence === null && line.startsWith(SECTION_HEADING_PREFIX)) {
      return section.slice(0, index);
    }
    openFence = fenceAfter(openFence, line);
  }
  return section;
}

// Every example block of the lines, in order, each as its lines between the fences. A block left
// open at the end is an error: an example the guard cannot see must not pass as an absent one.
export function exampleBlocks(lines: string[]): string[][] {
  const blocks: string[][] = [];
  let openFence: number | null = null;
  let openingIndex = -1;
  for (const [index, line] of lines.entries()) {
    const nextFence = fenceAfter(openFence, line);
    if (openFence === null && nextFence !== null) {
      openingIndex = index;
    } else if (openFence !== null && nextFence === null) {
      blocks.push(lines.slice(openingIndex + 1, index));
    }
    openFence = nextFence;
  }
  if (openFence !== null) {
    throw new Error(`the example block opened on line ${openingIndex + 1} is never closed`);
  }
  return blocks;
}

export function firstExampleBlock(lines: string[]): string[] {
  const [first] = exampleBlocks(lines);
  if (first === undefined) {
    throw new Error("the section shows no example block");
  }
  return first;
}

// The length of the fence that is open after this line, or null outside a block. A block closes
// only on a line of backticks alone at least as long as its opening run; a shorter run is content.
function fenceAfter(openFence: number | null, line: string): number | null {
  if (openFence === null) {
    return backtickRun(OPENING_FENCE, line);
  }
  const closingRun = backtickRun(CLOSING_FENCE, line);
  return closingRun !== null && closingRun >= openFence ? null : openFence;
}

function backtickRun(fence: RegExp, line: string): number | null {
  const run = fence.exec(line)?.[1];
  return run === undefined ? null : run.length;
}
