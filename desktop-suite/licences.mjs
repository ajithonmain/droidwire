// Writes THIRD-PARTY-LICENSES.txt: the full licence texts of everything inside the app. Called by vite.config.ts at the
// end of every build with the npm packages that really ended up in the page; the crates come from cargo.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const rule = '='.repeat(78)

const MIT = holder => `MIT License

Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation
files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy,
modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`

/** The texts that apply. Where the author offers a choice that includes MIT, MIT is taken. */
function texts(dir, license) {
  let files = fs.readdirSync(dir).filter(f => /^(licen[cs]e|copying|unlicense|notice|copyright)/i.test(f) && fs.statSync(path.join(dir, f)).isFile())
  const choice = /\bMIT\b/.test(license) && /( OR |\/)/.test(license) && !/ AND /.test(license)
  const mit = files.filter(f => /mit/i.test(f))
  if (choice && mit.length) files = mit
  return files.sort().map(f => fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n').trim())
}

/** Everything linked into the binary on a Mac: normal dependencies, without macros that only run while compiling. */
function crates() {
  const options = { cwd: path.join(here, 'src-tauri'), encoding: 'utf8', maxBuffer: 1 << 28 }
  const meta = JSON.parse(execFileSync('cargo', ['metadata', '--format-version', '1', '--filter-platform', 'aarch64-apple-darwin'], options))
  const packages = new Map(meta.packages.map(p => [p.id, p]))
  const nodes = new Map(meta.resolve.nodes.map(n => [n.id, n]))
  const seen = new Set([meta.resolve.root])
  for (const id of seen) {
    for (const d of nodes.get(id).deps) {
      const macro = packages.get(d.pkg).targets.some(t => t.kind.includes('proc-macro'))
      if (!macro && d.dep_kinds.some(k => k.kind === null)) seen.add(d.pkg)
    }
  }
  seen.delete(meta.resolve.root)
  const list = [...seen].map(id => packages.get(id)).map(p => {
    const license = p.license ?? ''
    return { name: p.name, version: p.version, license, source: p.repository ?? `https://crates.io/crates/${p.name}`, authors: p.authors, texts: texts(path.dirname(p.manifest_path), license) }
  })
  // Some crates are published without their licence file
  const sibling = { selectors: 'cssparser', 'alloc-stdlib': 'alloc-no-stdlib' } // same project, same licence
  for (const c of list.filter(c => c.texts.length === 0)) {
    const from = list.find(o => o.name === sibling[c.name] && o.license === c.license)
    if (from) c.texts = from.texts
    else if (/\bMIT\b/.test(c.license)) c.texts = [MIT(c.authors.map(a => a.replace(/ <.*/, '')).join(', ') || `the ${c.name} contributors`)]
  }
  return list
}

function npm(dir) {
  const p = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  const license = typeof p.license === 'string' ? p.license : ''
  const source = typeof p.repository === 'string' ? p.repository : p.repository?.url ?? p.homepage ?? `https://www.npmjs.com/package/${p.name}`
  return { name: p.name, version: p.version, license, source, texts: texts(dir, license) }
}

/** Packages with the same text share one copy of it. */
function section(title, list) {
  const missing = list.filter(p => !p.license || p.texts.length === 0)
  if (missing.length) throw new Error(`No licence text for: ${missing.map(p => p.name).join(', ')}`)
  const groups = new Map()
  for (const p of list.sort((a, b) => a.name.localeCompare(b.name))) {
    const key = p.texts.join('\n\n')
    groups.set(key, [...(groups.get(key) ?? []), `--- ${p.name} ${p.version} - ${p.license}\n    ${p.source}`])
  }
  return [rule, title, rule, '', ...[...groups].flatMap(([text, names]) => [...names, '', text, ''])]
}

export function writeLicences(npmDirs) {
  const native = fs.readFileSync(path.join(here, 'resources/NATIVE-LICENSES.txt'), 'utf8')
  const rust = crates()
  const packages = npmDirs.map(npm)
  const out = [
    'Droidwire - third-party licenses', '',
    'Droidwire itself is MIT licensed. The components below are distributed inside the app under their own licenses.', '',
    native.trim(), '',
    ...section('Rust crates compiled into the app', rust),
    ...section('Rust standard library', [{ name: 'std', version: 'as shipped with the Rust compiler', license: 'MIT OR Apache-2.0', source: 'https://github.com/rust-lang/rust', texts: [MIT('The Rust Project Contributors')] }]),
    ...section('JavaScript packages in the app', packages),
  ]
  fs.writeFileSync(path.join(here, 'THIRD-PARTY-LICENSES.txt'), out.join('\n'))
  console.log(`licences: ${rust.length} crates, ${packages.length} npm packages`)
}
