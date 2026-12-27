// Picking the newest of a group's events: argMax over the event's position in the chain.
//
// The position is packed into one integer. It orders exactly as the tuple of its parts
// does, since each part has its own bits, and argMax compares it several times faster than a
// tuple. A read that wants several columns of the row takes them as one tuple from one
// argMax, so they are of the same row and the position is compared once per row.

/** Orders as tuple(block_height, event_index). */
export const EVENT_POSITION = 'bitOr(bitShiftLeft(toUInt64(block_height), 32), toUInt64(event_index))'

/** Orders as tuple(block_height, event_index, ingested_at): of a replayed event, the copy written last. */
export const EVENT_VERSION = `bitOr(bitShiftLeft(toUInt128(${EVENT_POSITION}), 32), toUInt128(toUnixTimestamp(ingested_at)))`
