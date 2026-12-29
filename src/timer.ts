import { formatLocalTime } from "./time-format";
import chalk from "chalk";
import ora from "ora";
import { trackSpinner } from "./spinner";

export async function waitForMintTime(mintTime: Date, earlyFireMs: number = 0): Promise<void> {
  // Fire early by earlyFireMs — tx sits in mempool and lands the moment contract allows.
  // WARNING: earlyFireMs only helps if your RPC is on the same chain the contract
  // cares about. If the endpoints resolve to the wrong chain (e.g. a Base RPC
  // while the contract is on Ethereum), the tx is rejected or silently
  // misdirected. The fire path resolves the chainId from the endpoints and
  // refuses to sign when none of them answer, but it cannot tell a wrong chain
  // from a right one — that is what the chain flag is for.
  const fireTime = new Date(mintTime.getTime() - earlyFireMs);
  const now = new Date();
  const diff = fireTime.getTime() - now.getTime();

  if (diff <= 0) {
    console.log(chalk.yellow("  Fire time already passed — sending immediately."));
    return;
  }

  console.log(chalk.bold.white(`\n⏰ Mint time: ${formatLocalTime(mintTime)}`));
  if (earlyFireMs > 0) {
    console.log(chalk.bold.yellow(`  🔥 Early fire: ${earlyFireMs}ms before mint → firing at ${formatLocalTime(fireTime)}`));
  }
  console.log(chalk.gray(`  Now: ${formatLocalTime(now)} | Waiting ${Math.ceil(diff / 1000)}s...\n`));

  // If more than 10 seconds away, show a countdown spinner
  if (diff > 10000) {
    const spinner = ora({
      text: formatCountdown(fireTime),
      color: "cyan",
    }).start();
    trackSpinner(spinner);

    try {
      await new Promise<void>((resolve) => {
        const interval = setInterval(() => {
          const remaining = fireTime.getTime() - Date.now();

          if (remaining <= 5000) {
            clearInterval(interval);
            resolve();
          } else {
            spinner.text = formatCountdown(fireTime);
          }
        }, 500);
      });
    } finally {
      // Stopped on every path, including a signal: ora hides the cursor while it
      // runs, and a cursor that never comes back is a broken terminal.
      spinner.stop();
    }
  }

  // Precise wait for the last few seconds.
  //
  // Two hazards lived here, and both fired early rather than late:
  //
  //   setTimeout overflows past 2^31-1 ms (about 24.8 days) and is clamped to
  //   1 ms — so a mint scheduled a month out fired *immediately*, which is how a
  //   transaction gets sent to a stage that has not opened. The wait is now chunked,
  //   and every chunk re-reads the clock.
  //
  //   The final spin was unbounded: a clock stepped backwards by NTP in the last
  //   100 ms spun at 100% CPU until the clock caught up. It now spins for at most
  //   MAX_SPIN_MS and then re-sleeps.
  await sleepUntilNear(fireTime, 100);

  const untilFire = fireTime.getTime() - Date.now();
  if (untilFire > 0) {
    const spinUntil = Math.min(fireTime.getTime(), Date.now() + MAX_SPIN_MS);
    while (Date.now() < spinUntil) {
      // Spin-wait — burns CPU, but gives sub-ms precision on the last stretch.
    }
    // Whatever the spin did not cover (a clock step, a long GC pause) is slept.
    const left = fireTime.getTime() - Date.now();
    if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
  }

  console.log(chalk.bold.green("  🟢 FIRING!\n"));
}

function formatCountdown(target: Date): string {
  const diff = target.getTime() - Date.now();
  const hours = Math.floor(diff / 3600000);
  const minutes = Math.floor((diff % 3600000) / 60000);
  const seconds = Math.floor((diff % 60000) / 1000);

  if (hours > 0) {
    return `  Waiting... ${hours}h ${minutes}m ${seconds}s remaining`;
  }
  if (minutes > 0) {
    return `  Waiting... ${minutes}m ${seconds}s remaining`;
  }
  return `  Waiting... ${seconds}s remaining`;
}

/** setTimeout's ceiling. Above this Node clamps the delay to 1 ms. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** The longest stretch spent spinning on the clock. */
export const MAX_SPIN_MS = 150;

/**
 * Sleep until `fireTime` is within `slack` ms, in chunks no longer than a timer
 * can hold. Exported because the chunking is the part worth testing: a delay
 * above MAX_TIMEOUT_MS must never reach setTimeout unchanged.
 */
export async function sleepUntilNear(
  fireTime: Date,
  slack = 100,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => number = Date.now
): Promise<void> {
  for (;;) {
    const left = fireTime.getTime() - now() - slack;
    if (left <= 0) return;
    await sleep(Math.min(left, MAX_TIMEOUT_MS));
  }
}
