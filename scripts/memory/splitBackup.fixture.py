import asyncio
import pathlib
import sys
import tempfile

from backupRecovery import encode, write_new
from splitBackup import TABLES, capture, digest, independent_verify, restore


async def main():
    with tempfile.TemporaryDirectory(prefix="local-split-backup-") as root:
        root = pathlib.Path(root)
        data = root / "source"
        (data / "conversations").mkdir(parents=True)
        (data / "conversations" / "fixture.json").write_text('{"text":"fictional example"}')
        tables = {name: [{"fixture": name}] for name in TABLES}
        snapshot = {"format": 1, "database": "xiangxiang_memory_core", "tables": tables}

        async def snapshot_database(destination):
            sha = digest(snapshot)
            write_new(destination, encode({"sha256": sha, "snapshot": snapshot}).encode("utf-8"))
            return {"sha256": sha}

        async def restore_database(source):
            assert source.is_file()
            return {"sha256": digest(snapshot), "tables": len(TABLES), "database": "isolated_fixture"}

        async def read(database):
            assert database == "isolated_fixture"
            return tables

        captured = await capture(root / "sealed", data, snapshot_database)
        restored = await restore(root / "sealed", root / "restore", captured, restore_database)
        proof = await independent_verify(root / "sealed", root / "restore", captured, restored, read)
        assert proof["files"] == 1 and set(proof["tableSha256"]) == set(TABLES)

        async def wrong_table_same_count(_database):
            return {**tables, "audit": [{"fixture": "different row value"}]}

        try:
            await independent_verify(root / "sealed", root / "restore", captured, restored, wrong_table_same_count)
        except ValueError as error:
            assert str(error) == "restore_values_unconfirmed"
        else:
            raise AssertionError("same-size table corruption was accepted")

        restored_file = root / "restore" / "data" / "conversations" / "fixture.json"
        restored_file.write_text('{"text":"incorrect example"}')
        try:
            await independent_verify(root / "sealed", root / "restore", captured, restored, read)
        except ValueError:
            pass
        else:
            raise AssertionError("modified restored file was accepted")

        print("split backup fixture: separate capture, restore and independent verification passed")


if __name__ == "__main__":
    assert len(sys.argv) == 1
    asyncio.run(main())
