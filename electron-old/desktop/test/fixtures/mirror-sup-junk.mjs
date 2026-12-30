// Fake supervisor for protocol-garbage tests. Prints junk on stdout; every mode self-exits within 10 s (limit 30 s).
// Usage: node mirror-sup-junk.mjs <mode>
const mode = process.argv[2]
const hard = setTimeout(() => process.exit(0), 10000)
process.stdin.on('error', () => undefined)
process.stdin.on('end', () => { clearTimeout(hard); process.exit(0) })
let buf = ''
switch (mode) {
  case 'junk-first':
    // junk before any HELLO
    process.stdout.write('BOGUS NOT A FRAME\n')
    process.stdin.resume()
    break
  case 'junk-after-go':
    // a valid HELLO, then STARTED on GO, then an invalid frame
    process.stdout.write('HELLO v1\n')
    process.stdin.on('data', (c) => {
      buf += String(c)
      if (buf.includes('GO\n') && !globalThis.__sent) {
        globalThis.__sent = true
        process.stdout.write('STARTED pid=1\n')
        process.stdout.write('THIS IS NOT PROTOCOL\n')
      }
      if (buf.includes('STOP\n')) { clearTimeout(hard); process.exit(0) }
    })
    break
  default:
    clearTimeout(hard)
    process.stderr.write(`unknown mode ${mode}\n`)
    process.exit(2)
}
