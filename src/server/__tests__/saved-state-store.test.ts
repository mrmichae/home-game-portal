import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { webCheckpointCompatibility } from "../../domain/types.js";
import { CatalogRepository } from "../catalog-repository.js";
import { openMemoryDatabase } from "../database.js";
import { SavedStateStore } from "../saved-state-store.js";

const temporaryDirectories: string[] = [];
const migrationsDir = path.resolve(process.cwd(), "migrations");

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("Saved State Store", () => {
  it("keeps durable states and thumbnails independent from rolling checkpoints", async () => {
    const { store, context, database } = await fixture("portal-saved-states-");
    const saved = await store.save(context, Buffer.from([1, 2, 3]), 240, { capturedAt: new Date("2026-11-03T20:42:00.000Z") });
    await store.attachThumbnail(saved.id, context, Buffer.from("image"), "image/webp");
    const renamed = store.rename(saved.id, context, "Before the final castle");

    expect(renamed).toMatchObject({ label: "Before the final castle", capturedFrame: 240 });
    expect(renamed?.thumbnailUrl).toContain(`/saved-states/${saved.id}/thumbnail`);
    expect(await store.readState(saved.id, context)).toEqual(Buffer.from([1, 2, 3]));
    expect(await store.readThumbnail(saved.id, context)).toEqual({ data: Buffer.from("image"), contentType: "image/webp" });
    expect(await store.delete(saved.id, context)).toBe(true);
    expect(store.list(context)).toEqual([]);
    database.close();
  });

  it("never silently evicts a manual state when the per-game limit is reached", async () => {
    const { savesRoot, context, database } = await fixture("portal-saved-state-limit-");
    const store = new SavedStateStore(savesRoot, database, 2);
    await store.save(context, Buffer.from([1]), 1);
    await store.save(context, Buffer.from([2]), 2);

    await expect(store.save(context, Buffer.from([3]), 3)).rejects.toThrow("Overwrite or delete a slot");
    expect(store.list(context)).toHaveLength(2);
    database.close();
  });

  it("detects corruption without deleting the saved-state record", async () => {
    const { savesRoot, store, context, database } = await fixture("portal-saved-state-integrity-");
    const saved = await store.save(context, Buffer.from([1, 2, 3]), 3);
    const row = database.prepare("SELECT relative_path FROM manual_saved_states WHERE id = ?").get(saved.id) as unknown as { relative_path: string };
    await writeFile(path.join(savesRoot, row.relative_path), Buffer.from([9]));

    await expect(store.readState(saved.id, context)).rejects.toThrow("integrity check");
    expect(store.list(context)).toHaveLength(1);
    expect(await readFile(path.join(savesRoot, row.relative_path))).toEqual(Buffer.from([9]));
    database.close();
  });

  it("overwrites a full slot in place and publishes a new thumbnail with the state", async () => {
    const { savesRoot, context, database } = await fixture("portal-saved-state-overwrite-");
    const store = new SavedStateStore(savesRoot, database, 1);
    const first = await store.save(context, Buffer.from([1]), 1, {
      thumbnail: { data: Buffer.from("old"), contentType: "image/png" },
    });
    store.rename(first.id, context, "Castle");
    await expect(store.save({ ...context, playerKey: "other" }, Buffer.from([9]), 9, { replaceId: first.id })).rejects.toThrow("unavailable");
    await expect(store.save(context, Buffer.alloc(0), 9, { replaceId: first.id })).rejects.toThrow("empty");
    expect(await store.readState(first.id, context)).toEqual(Buffer.from([1]));

    const replaced = await store.save(context, Buffer.from([2]), 2, {
      replaceId: first.id,
      capturedAt: new Date("2026-11-28T20:42:00.000Z"),
      thumbnail: { data: Buffer.from("new"), contentType: "image/webp" },
    });
    expect(store.list(context)).toEqual([replaced]);
    expect(replaced).toMatchObject({ id: first.id, label: "Castle", capturedFrame: 2, createdAt: "2026-11-28T20:42:00.000Z" });
    expect(replaced.thumbnailUrl).not.toBe(first.thumbnailUrl);
    expect(await store.readState(first.id, context)).toEqual(Buffer.from([2]));
    expect(await store.readThumbnail(first.id, context)).toEqual({ data: Buffer.from("new"), contentType: "image/webp" });
    database.close();
  });
});

async function fixture(prefix: string) {
  const savesRoot = await mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(savesRoot);
  const database = openMemoryDatabase(migrationsDir);
  const catalog = new CatalogRepository(database);
  catalog.ensureLibrarySource("/roms");
  catalog.commitScan([{
    relativePath: "Test Game.nes", displayName: "Test Game", platform: "nes" as const,
    contentHash: "rom-hash", byteSize: 1, modifiedAtMs: 1,
  }]);
  const game = catalog.getGame(catalog.listGames()[0].id)!;
  const context = {
    gameId: game.id, editionId: game.editionId, playerKey: "household", romContentHash: "rom-hash",
    compatibility: webCheckpointCompatibility("fceumm"),
  };
  return { savesRoot, database, store: new SavedStateStore(savesRoot, database), context };
}
