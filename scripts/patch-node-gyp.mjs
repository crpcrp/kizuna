// node-gyp 12 pipes header downloads into tar 7's stream API, which the tar 8
// override in package.json removes. Drop this once node-gyp depends on tar 8.
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const file = fileURLToPath(new URL('../node_modules/node-gyp/lib/install.js', import.meta.url))

const original = `            await pipeline(
              res.body,
              // content checksum
              new ShaSum((_, checksum) => {
                const filename = path.basename(release.tarballUrl).trim()
                contentShasums[filename] = checksum
                log.verbose('content checksum', filename, checksum)
              }),
              tar.extract({
                strip: 1,
                cwd: tarExtractDir,
                filter: isValid,
                onwarn
              })
            )`

const patched = `            const data = Buffer.concat(await res.body.toArray())
            const filename = path.basename(release.tarballUrl).trim()
            contentShasums[filename] = crypto.createHash('sha256').update(data).digest('hex')
            log.verbose('content checksum', filename, contentShasums[filename])
            await tar.extract({
              input: data,
              strip: 1,
              cwd: tarExtractDir,
              filter: isValid,
              onwarn
            })`

const source = readFileSync(file, 'utf8')
if (source.includes(patched)) process.exit(0)
if (!source.includes(original)) {
  console.error(`patch-node-gyp: unexpected ${file}; update or remove this patch.`)
  process.exit(1)
}
writeFileSync(file, source.replace(original, patched))
console.log('patch-node-gyp: patched node-gyp for tar 8.')
