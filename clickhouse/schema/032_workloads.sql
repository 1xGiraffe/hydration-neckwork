-- Who goes first when the server is short of CPU: the live followers (raw-live, main-live),
-- whose rows readers wait for. They name the workload `live` on their connection
-- (LIVE_WORKLOAD in src/db/client.ts) and the views their inserts push into run in it too.
-- Everything else, page queries, backfills, snapshots and jobs, names none and runs in
-- `default`.
--
-- `default` may use 87% of the CPU the server may use, so a burst of other statements
-- never spends the container's whole CPU quota, which would stop the live inserts with it.
-- `max_cpu_share` counts from the quota in force when the server starts, or from the host's
-- cores without one: a changed quota needs a server restart, not an edit here. The figure in
-- force is `max_speed` (nanoseconds of CPU a second) of /all/prio/default/throttler in
-- system.scheduler. `max_burst_cpu_seconds` is part of the limit: its default lets every
-- burst of up to a whole CPU second pass above it. Raising either one gives back some of
-- what the live inserts gain; `live` itself has no limit.
--
-- Once a CPU resource exists, the server's own limit on running query threads
-- (`concurrent_threads_soft_limit_ratio_to_cores`) no longer applies to queries, so
-- `default` states it here. Live statements never wait for a thread.
--
-- The server keeps these objects in its data directory. The names here and in LIVE_WORKLOAD
-- change together: an unknown name is no error, it runs unmanaged. A server that refuses
-- these statements runs without them (schemaBootstrap.ts warns and goes on). To remove
-- them on a running server, drop the resource first: a statement that waits for CPU in a
-- workload that is dropped before the resource never ends.
CREATE RESOURCE IF NOT EXISTS cpu (MASTER THREAD, WORKER THREAD);

CREATE WORKLOAD IF NOT EXISTS all;

CREATE OR REPLACE WORKLOAD live IN all SETTINGS priority = -1;

CREATE OR REPLACE WORKLOAD default IN all SETTINGS max_concurrent_threads_ratio_to_cores = 2, max_cpu_share = 0.87, max_burst_cpu_seconds = 0.2;
