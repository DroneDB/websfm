// The files of a finished run by size and hash, for the comparison after they were copied.
import { manifest } from '../laptop/agent/manifest.mjs'

console.log(JSON.stringify(await manifest(process.argv[2], ['profile', 'tmp'])))
