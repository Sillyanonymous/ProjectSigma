// A child process stopped with everything it started: the managed browser, the migration's CLI.

import { spawnSync } from 'node:child_process';

/**
 * Stop a child with its tree. proc.kill() on Windows ends one pid, so taskkill /T there.
 * @param {import('node:child_process').ChildProcess} proc
 * @param {string} [signal] the signal off Windows (SIGTERM when absent)
 */
export function killTree(proc, signal) {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    try {
        if (process.platform === 'win32' && proc.pid) spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        else proc.kill(signal);
    } catch { /* already gone */ }
}

// a kill, a Ctrl+C, and a closed terminal (which the launcher passes on)
const END_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];

/**
 * Run stop when the server ends (exit or an end signal); a signal is raised again after it, so it still ends the process.
 * @returns {() => void} takes the listeners off again, for a stop whose child ends before the server
 */
export function onServerExit(stop) {
    const onSignal = (signal) => {
        stop();
        // run once: the exit a refused raise ends with would run it again
        process.removeListener('exit', stop);
        if (process.listenerCount(signal)) return;
        // Windows raises no SIGHUP, so the server ends by its own exit
        try { process.kill(process.pid, signal); } catch { process.exit(129); }
    };
    process.once('exit', stop);
    for (const signal of END_SIGNALS) process.once(signal, onSignal);
    return () => {
        process.removeListener('exit', stop);
        for (const signal of END_SIGNALS) process.removeListener(signal, onSignal);
    };
}
