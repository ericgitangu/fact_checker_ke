#!/usr/bin/env python3
"""Lists what the repo's cleanup policy would delete. Changes nothing.

A local simulation of "delete everything except the N newest versions of each
package and versions with a protected tag or digest". It is not Artifact
Registry's own dry run: confirm with that before turning dry run off.

    gcloud artifacts docker images list LOCATION-docker.pkg.dev/P/REPO \
        --include-tags --format=json | preview_cleanup.py --keep 5
"""

import argparse
import json
import sys
from collections import defaultdict


def plan(images, keep, tag_prefixes=("keep-",), digests=()):
    """Returns (package, version, tags, reason) per image; reason None = delete."""
    by_package = defaultdict(list)
    for image in images:
        by_package[image["package"]].append(image)

    result = []
    for package in sorted(by_package):
        versions = sorted(by_package[package], key=lambda i: i["createTime"], reverse=True)
        for rank, image in enumerate(versions):
            tags = image.get("tags") or []
            if isinstance(tags, str):
                tags = [t.strip() for t in tags.split(",") if t.strip()]
            version = image["version"]
            reason = None
            if rank < keep:
                reason = f"newest {keep}"
            elif any(t.startswith(p) for t in tags for p in tag_prefixes):
                reason = "protected tag"
            elif any(version.startswith(d) for d in digests):
                reason = "pinned digest"
            result.append((package, version, tags, reason))
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--keep", type=int, required=True)
    parser.add_argument("--tag-prefix", action="append", default=[])
    parser.add_argument("--digest", action="append", default=[])
    args = parser.parse_args(argv)

    rows = plan(json.load(sys.stdin), args.keep, ("keep-", *args.tag_prefix), args.digest)
    for package, version, tags, reason in rows:
        name = package.rsplit("/", 1)[-1]
        verdict = f"keep ({reason})" if reason else "DELETE"
        print(f"{verdict:24} {name:18} {version[:19]:19} {','.join(tags)[:60]}")
    deleted = sum(1 for row in rows if row[3] is None)
    print(f"\n{deleted} of {len(rows)} versions would be deleted")


if __name__ == "__main__":
    main()
