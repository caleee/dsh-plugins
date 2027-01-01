#!/usr/bin/env node
/**
 * repo-guard CLI entry — thin wrapper over lib.main(); all logic lives in lib.js so the
 * DSH tool (`repo_guard`) and the CLI share one implementation.
 */
import { main } from '../lib.js'

const code = main(process.argv.slice(2))
process.exitCode = typeof code === 'number' ? code : 0
