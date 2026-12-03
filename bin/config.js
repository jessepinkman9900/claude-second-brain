import { join } from "path"
import { homedir } from "os"

// The central csb config, shared by bin/create.js and bin/mcp.js.
export const CSB_ROOT   = join(homedir(), ".claude-second-brain")
export const CSB_CONFIG = join(CSB_ROOT, "config.toml")

export function parseConfig(content) {
  if (!content) return { defaultBrain: null, brains: [], header: "" }
  const blocks = content.split(/\n(?=\[\[brains\]\])/)
  const header = blocks[0] || ""
  // Prefer `default = …` over legacy `active = …` so existing configs upgrade
  // transparently on the next write.
  const defaultMatch =
    header.match(/^default\s*=\s*"([^"]+)"/m) ||
    header.match(/^active\s*=\s*"([^"]+)"/m)
  const brains = blocks.slice(1).map(block => {
    const get = re => (block.match(re) || [])[1] || ""
    return {
      raw: block,
      name: get(/^name\s*=\s*"([^"]+)"/m),
      path: get(/^path\s*=\s*"([^"]+)"/m),
      qmd_index: get(/^qmd_index\s*=\s*"([^"]*)"/m),
      created: get(/^created\s*=\s*"([^"]*)"/m),
      git_remote: get(/^git_remote\s*=\s*"([^"]*)"/m),
    }
  }).filter(b => b.name)
  return { defaultBrain: defaultMatch ? defaultMatch[1] : null, brains, header }
}
