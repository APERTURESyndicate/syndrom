# Tasks, channels and cancellation: how it is built

The [introduction](start.md) describes `task`, `sleep`, `every`, channels, `select` and `atomic` as the program sees them. Here are the decisions of the implementation.

## The scheduler

- A task is a fiber with its own stack (8 MB reserved, memory is committed as it grows). Any function may wait, so `fn:async` is only a mark of an effect, not another way of compiling.
- Each thread has its own scheduler: a queue of ready tasks, timers and a completion port (IOCP). A task lives all its life on the thread where it began. `task` begins on the current thread, `task:parallel` on a thread from the pool.
- `task` runs at once up to the first wait, then control returns to the parent.
- To wake a task of another thread is to post a message to its port. The message holds a reference to the task's block.
- Waiting is built as park/wake with possible spurious wakeups: whoever wakes up always checks the condition again.
- The scheduler is switched on at the first `task`. A program without tasks pays nothing.
- If all tasks are waiting and there is nobody to wake them, it is `trap: deadlock` with the place, exit code 101.

## Ownership

- `task<T>` owns a task. `await` takes it and gives `result<T, Error>`; if the body itself returns a result, no second layer appears. Releasing a task that nobody has awaited cancels it and waits for its end.
- A `task` block without a name belongs to the body of the function: a hidden list of tasks stands before the top-level statement inside which the block is written. Otherwise a `task` inside a `for` or an `if` would be canceled at the end of the same pass.
- Capture: Copy values are copied; channels and `shared` are cloned; the rest is taken by reference, and with `name:own` in the body it is moved. The lifetime of the references is checked by the ordinary borrow check.
- `task:parallel` requires Send of what is captured and of the result; an ordinary task does not need it, it does not change threads.
- The error of a block without a name and the error of a task that nobody awaited are not lost: `trap: task failed: …`, exit code 101.

## Cancellation

- Cancellation takes effect at the points of waiting: sleep, await, send, recv, select, locking a mutex.
- A canceled task does not get an error but winds down: every function on the way runs its defers and releases and returns. Whoever waits for such a task gets `Error.TaskCancelled`.
- Technically, after every call that may wait there is a check of a thread flag. Which calls may wait is decided by an analysis of the whole program (`llvm/cuts.ts`); elsewhere there is no check.
- During the winding down the flag is cleared, so `defer` and `drop` may wait themselves. A release never starts a winding down. A `defer` on the ordinary way out is a release too: a cancellation that is pending then, or comes while it runs, is noticed at the next wait after it. A task can carry one without having waited at all, when it was busy computing or when a task of a request has ended in a `trap` before the route waited for it.
- `await job timeout N`: when the time runs out, the task is canceled, its end is waited for, and the result is `Error.Timeout`.

## Channels

- `chan<T> N` is a shared block with a reference count, a lock and a queue. With N = 0 the sender waits until its value is taken; on cancellation or closing, an untaken value returns to it and is released.
- `close` does not throw away what is already in the queue. After it, `recv` gives `Error.ChannelClosed`.
- A channel does not close by itself when the senders are gone: reading and writing are possible through one and the same variable, and it may also be inside a `shared`, so "there are no senders left" cannot be learned from the reference count. Whoever has finished sending closes it. If they forget, the program does not hang when there is nothing more to wait for: it stops with `deadlock`.
- `select` polls the branches in a circle, each time starting from the next one; if none is ready, it waits on all of them at once.

## Shared values

- `:atomic` is the type `atomic<T>`; a read by name and every operation are seen whole by other tasks. With bounds, or with `*` and `/`, it is a compare-and-swap loop. Weak memory orders are only in `std/sync`.
- Values that other threads change under the reader's eyes (`:racy` in the standard library) get no `noalias` and `readonly` promises from LLVM.
- `every N` is a child task like a `task` block; missed ticks are not made up.
- `fs.watch "src" event` is a child task too. The watch is opened at once, before the first turn of the task, so changes made by the very next line are not lost. `event.path` begins with the path given to the watch, as in `fs.list`: it can be opened at once. `event.kind` is created, modified, removed, renamed (the old path is in `event.from`) or overflow: the system did not manage to record the changes, the folder has to be read again, the watch goes on. An error ends the watch: it arrives in the `on_fail` under the line, and without one it stops the program, as in a `task` block.
- The functions of the standard library are carried to their end on cancellation, except those marked `:cut`: these can be abandoned halfway.
- `exit` first lets the task that called it run its `defer`s and release everything it holds, together with its child tasks, and only then ends the program; the other tasks stay as they are. The path is the same as in cancellation. The program does not wait for one that has not stopped in 5 seconds. `exit` ends the program at once, without cleanup, from `drop`, from a `:export` function called by JavaScript, from code called by a library function without `:cut` (your own `cmp` under `sort`), and with `--hot`. A program without tasks pays for this only where the word `exit` is written (`runtime/quit.ll`). `abort` is always immediate.
- What would hold a thread goes to a helper thread (`_blocking`): walking, copying and removing folders, starting a program, reading a whole file. Cancellation interrupts it too: an unfinished copy is removed, a removal stops between files.
- Waiting for another program does not occupy a thread: its pipes are polled without waiting, between the polls the task sleeps. Cancellation and `await … timeout` stop the program together with everything it has started.
- The modules of the library switch the scheduler on only by a list (`driver/load.ts`), not by words in the text: `use std/fs` by itself does not bring tasks into a program.
- A log record goes to the system at once and whole, under a lock: there is no buffer, nothing to lose; `log.flush` waits for the disk on a helper thread.
- The log, random numbers, output and reading a line of input are guarded by short locks; without `task:parallel` there are no locks in the program.
- `synd profile` builds the program with measurements (`std/core/_profile.synd`); in an ordinary build nothing is left of `profile` and `fn:profile`. The counters lie in a file shared with `synd`, and it prints the report, so the figures are not lost on a panic or on Ctrl+C. Each task has its own time: while it waits, processor time does not run; a task started inside a block is not part of it, and a helper thread (`_blocking`) is charged to the one that waits for it.
- `test:instant` gives a test a time of its own (`_Instant` in `std/core/_task.synd`): `_now_ns` and `_clock_ns` read it, and when nothing can run, `_wait` moves it to the nearest timer instead of sleeping. All its tasks, those of `task:parallel` too, live on one thread; `_choose` picks the next one among the first 16 that can run, by the seed and the number of the try. The first try keeps the usual order. Two promises hold in every order: a task begins at once, and whoever has started it goes on first at its first wait. What would hold a thread is done in place. Tasks change only where they wait, so a race between two cores inside one step is not found this way. A program without such a test has none of this in it: `_has_instant` is decided while it is built.
