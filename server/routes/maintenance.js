import { Router } from 'express';
import { config } from '../config.js';
import { ftsMergeActivity, ftsUpkeepStatus, noteFtsActivity, tidyFtsNow } from '../db/fts-merge.js';
import { declineMemoryHint, memoryHint, noteLibraryActivity } from '../lib/library-preload.js';

// The HTTP shape only; each piece of upkeep lives where it runs
export const maintenanceRouter = Router();

const maintenanceState = (db) => ({ searchIndex: ftsMergeActivity(db), memoryHint: memoryHint(db) });

/** What the library's background upkeep is doing now, read again on every maintenance record of the feed. */
maintenanceRouter.get('/', (req, res) => {
    res.json(maintenanceState(req.db));
});

/** No Thanks on the memory hint, answered with the state it leaves. */
maintenanceRouter.delete('/memory-hint', (req, res) => {
    declineMemoryHint(req.db);
    res.json(maintenanceState(req.db));
});

// the reader is using the library: background upkeep holds off until it sits idle again, and the file cache is checked
maintenanceRouter.post('/activity', (req, res) => {
    noteFtsActivity(req.db);
    noteLibraryActivity(req.db);
    res.status(204).end();
});

/** Settings' Search Index group in one round trip: each index's shape and drift, the last tidy-up and failure, the one running, the server's memory switch. */
maintenanceRouter.get('/search-index', (req, res) => {
    res.json({ ...ftsUpkeepStatus(req.db), libraryMemory: config.libraryMemory });
});

// started or queued at once and answered; the tidy-up runs beside the server, followed through the maintenance records
maintenanceRouter.post('/search-index/tidy', (req, res) => {
    const out = tidyFtsNow(req.db);
    res.status(out.started ? 202 : 200).json(out);
});
