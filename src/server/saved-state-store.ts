import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { SAVED_STATE_LIMIT, type SavedState } from "../domain/types.js";
import { checkpointFormatKey, type CheckpointContext } from "./checkpoint-store.js";
import type { PortalDatabase } from "./database.js";
import { resolveLibraryPath } from "./path-security.js";

interface SavedStateCapture {
  replaceId?: string;
  thumbnail?: { data: Buffer; contentType: string };
  capturedAt?: Date;
}

export class SavedStateConflictError extends Error {}

interface SavedStateRow {
  id: string;
  relative_path: string;
  byte_size: number;
  state_sha256: string;
  captured_frame: number;
  label: string | null;
  thumbnail_relative_path: string | null;
  thumbnail_content_type: string | null;
  created_at: string;
}

/** Owns durable, player-created states. Unlike recovery checkpoints, these are never pruned. */
export class SavedStateStore {
  constructor(
    private readonly savesRoot: string,
    private readonly database: PortalDatabase,
    private readonly maximumPerGame = SAVED_STATE_LIMIT,
  ) {}

  list(context: CheckpointContext): SavedState[] {
    return this.database.prepare(
      `SELECT id, relative_path, byte_size, state_sha256, captured_frame, label,
              thumbnail_relative_path, thumbnail_content_type, created_at
       FROM manual_saved_states
       WHERE edition_id = ? AND player_key = ?
       ORDER BY created_at DESC`,
    ).all(context.editionId, context.playerKey).map((row) => this.toSavedState(row as unknown as SavedStateRow, context));
  }

  find(savedStateId: string, context: CheckpointContext): SavedState | null {
    const row = this.findRow(savedStateId, context);
    return row ? this.toSavedState(row, context) : null;
  }

  async save(context: CheckpointContext, data: Buffer, capturedFrame: number, capture: SavedStateCapture = {}): Promise<SavedState> {
    if (!data.byteLength) throw new Error("Saved state is empty.");
    if (!Number.isSafeInteger(capturedFrame) || capturedFrame < 0) throw new Error("Captured frame is invalid.");
    const prior = capture.replaceId ? this.findRow(capture.replaceId, context) : null;
    if (capture.replaceId && !prior) {
      throw new SavedStateConflictError("That saved state is unavailable to overwrite.");
    }
    const createdAt = (capture.capturedAt ?? new Date()).toISOString();
    const revision = randomBytes(18).toString("base64url");
    const id = prior?.id ?? revision;
    const relativeDirectory = path.posix.join(context.playerKey, context.gameId, "saved-states");
    const relativePath = path.posix.join(relativeDirectory, `${revision}.state`);
    const thumbnailPath = capture.thumbnail ? path.posix.join(relativeDirectory, `${revision}.preview`) : null;
    const directory = resolveLibraryPath(this.savesRoot, relativeDirectory);
    const destination = resolveLibraryPath(this.savesRoot, relativePath);
    const thumbnailDestination = thumbnailPath ? resolveLibraryPath(this.savesRoot, thumbnailPath) : null;
    const checksum = createHash("sha256").update(data).digest("hex");
    await mkdir(directory, { recursive: true });
    try {
      await writeFile(destination, data, { flag: "wx" });
      if (thumbnailDestination && capture.thumbnail) await writeFile(thumbnailDestination, capture.thumbnail.data, { flag: "wx" });
      // Publish both files together after the writes succeed. The old slot remains
      // readable until its database row points at the new generation.
      this.assertContext(context);
      if (prior) {
        const result = this.database.prepare(
          `UPDATE manual_saved_states SET relative_path = ?, byte_size = ?, state_sha256 = ?,
             captured_frame = ?, created_at = ?, updated_at = ?, thumbnail_relative_path = ?, thumbnail_content_type = ?
           WHERE id = ? AND relative_path = ? AND thumbnail_relative_path IS ?`,
        ).run(relativePath, data.byteLength, checksum, capturedFrame, createdAt, createdAt,
          thumbnailPath, capture.thumbnail?.contentType ?? null, id, prior.relative_path, prior.thumbnail_relative_path);
        if (!result.changes) throw new SavedStateConflictError("That saved state changed. Reopen the picker and try again.");
      } else {
        if (this.list(context).length >= this.maximumPerGame) {
          throw new SavedStateConflictError(`Each game can keep ${this.maximumPerGame} saved states. Overwrite or delete a slot to make room.`);
        }
        this.database.prepare(
          `INSERT INTO manual_saved_states(
             id, edition_id, player_key, format_key, rom_content_hash, relative_path,
             byte_size, state_sha256, captured_frame, created_at, updated_at,
             thumbnail_relative_path, thumbnail_content_type
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, context.editionId, context.playerKey, checkpointFormatKey(context.compatibility),
          context.romContentHash, relativePath, data.byteLength, checksum, capturedFrame, createdAt, createdAt,
          thumbnailPath, capture.thumbnail?.contentType ?? null);
      }
    } catch (error) {
      await this.removeCaptureFiles(relativePath, thumbnailPath);
      throw error;
    }
    const savedState = this.find(id, context)!;
    if (prior) await this.removeCaptureFiles(prior.relative_path, prior.thumbnail_relative_path);
    return savedState;
  }

  private async removeCaptureFiles(...paths: Array<string | null>): Promise<void> {
    await Promise.all(paths.map(async (relativePath) => {
      if (!relativePath) return;
      try {
        await removeFile(resolveLibraryPath(this.savesRoot, relativePath));
      } catch (error) {
        console.warn("Could not remove an unreferenced saved-state file.", error);
      }
    }));
  }

  async readState(savedStateId: string, context: CheckpointContext): Promise<Buffer | null> {
    const row = this.findRow(savedStateId, context);
    if (!row) return null;
    const data = await readFile(resolveLibraryPath(this.savesRoot, row.relative_path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!data) return null;
    const checksum = createHash("sha256").update(data).digest("hex");
    if (data.byteLength !== row.byte_size || checksum !== row.state_sha256) throw new Error("Saved state data failed its integrity check.");
    return data;
  }

  async attachThumbnail(savedStateId: string, context: CheckpointContext, data: Buffer, contentType: string): Promise<SavedState> {
    const row = this.findRow(savedStateId, context);
    if (!row) throw new Error("Saved state is unavailable.");
    const extension = contentType === "image/webp" ? "webp" : contentType === "image/jpeg" ? "jpg" : "png";
    const relativePath = path.posix.join(context.playerKey, context.gameId, "saved-states", `${randomBytes(18).toString("base64url")}.${extension}`);
    const destination = resolveLibraryPath(this.savesRoot, relativePath);
    const temporary = `${destination}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temporary, data, { flag: "wx" });
    await rename(temporary, destination);
    const result = this.database.prepare(
      `UPDATE manual_saved_states SET thumbnail_relative_path = ?, thumbnail_content_type = ?, updated_at = ?
       WHERE id = ? AND relative_path = ? AND thumbnail_relative_path IS ?`,
    ).run(relativePath, contentType, new Date().toISOString(), savedStateId, row.relative_path, row.thumbnail_relative_path);
    if (!result.changes) {
      await this.removeCaptureFiles(relativePath);
      throw new SavedStateConflictError("That saved state changed before its screenshot could be attached.");
    }
    const savedState = this.find(savedStateId, context)!;
    await this.removeCaptureFiles(row.thumbnail_relative_path);
    return savedState;
  }

  async readThumbnail(savedStateId: string, context: CheckpointContext): Promise<{ data: Buffer; contentType: string } | null> {
    const row = this.findRow(savedStateId, context);
    if (!row?.thumbnail_relative_path || !row.thumbnail_content_type) return null;
    const data = await readFile(resolveLibraryPath(this.savesRoot, row.thumbnail_relative_path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    return data ? { data, contentType: row.thumbnail_content_type } : null;
  }

  rename(savedStateId: string, context: CheckpointContext, label: string): SavedState | null {
    const normalized = label.trim().slice(0, 60);
    const result = this.database.prepare(
      `UPDATE manual_saved_states SET label = ?, updated_at = ? WHERE id = ? AND edition_id = ? AND player_key = ?`,
    ).run(normalized || null, new Date().toISOString(), savedStateId, context.editionId, context.playerKey);
    return result.changes ? this.find(savedStateId, context) : null;
  }

  async delete(savedStateId: string, context: CheckpointContext): Promise<boolean> {
    const row = this.findRow(savedStateId, context);
    if (!row) return false;
    this.database.prepare("DELETE FROM manual_saved_states WHERE id = ? AND edition_id = ? AND player_key = ?")
      .run(savedStateId, context.editionId, context.playerKey);
    await Promise.all([
      removeFile(resolveLibraryPath(this.savesRoot, row.relative_path)),
      row.thumbnail_relative_path ? removeFile(resolveLibraryPath(this.savesRoot, row.thumbnail_relative_path)) : Promise.resolve(),
    ]);
    return true;
  }

  private findRow(savedStateId: string, context: CheckpointContext): SavedStateRow | null {
    const row = this.database.prepare(
      `SELECT id, relative_path, byte_size, state_sha256, captured_frame, label,
              thumbnail_relative_path, thumbnail_content_type, created_at
       FROM manual_saved_states
       WHERE id = ? AND edition_id = ? AND player_key = ? AND format_key = ? AND rom_content_hash = ?`,
    ).get(savedStateId, context.editionId, context.playerKey, checkpointFormatKey(context.compatibility), context.romContentHash);
    return (row as unknown as SavedStateRow | undefined) ?? null;
  }

  private assertContext(context: CheckpointContext): void {
    const source = this.database.prepare(
      `SELECT 1 FROM editions JOIN game_files ON game_files.edition_id = editions.id
       WHERE editions.id = ? AND editions.game_id = ? AND game_files.content_hash = ? AND game_files.active = 1 LIMIT 1`,
    ).get(context.editionId, context.gameId, context.romContentHash);
    if (!source) throw new Error("Saved-state Game File identity is no longer current.");
  }

  private toSavedState(row: SavedStateRow, context: CheckpointContext): SavedState {
    const query = `profile=${encodeURIComponent(context.playerKey)}`;
    return {
      id: row.id,
      label: row.label,
      capturedFrame: row.captured_frame,
      createdAt: row.created_at,
      thumbnailUrl: row.thumbnail_relative_path
        ? `/api/games/${context.gameId}/saved-states/${row.id}/thumbnail?${query}&v=${encodeURIComponent(path.posix.basename(row.thumbnail_relative_path))}`
        : null,
    };
  }
}

async function removeFile(filePath: string): Promise<void> {
  await unlink(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}
