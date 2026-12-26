import io
import os
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

with patch.dict(os.environ, GITHUB_REPOSITORY="unit/project", GITHUB_REPOSITORY_OWNER="unit"):
    import ghcr_prune_dev_images as prune


def version(vid, *tags):
    return {
        "id": vid,
        "name": f"digest-{vid}",
        "created_at": str(vid),
        "metadata": {"container": {"tags": list(tags)}},
    }


class RetentionTests(unittest.TestCase):
    def run_cleanup(self, latest, protected=None, dry_run=False):
        old = version(1, "dev-old")
        versions = [old, version(2, "dev-new"), version(3, "latest"), version(4)]
        with (
            patch.object(prune, "KEEP", 1),
            patch.dict(os.environ, DRY_RUN=str(dry_run)),
            patch.object(prune, "package_base", return_value="/package"),
            patch.object(prune, "release_protect_set", side_effect=[(set(), []), (protected or set(), [])]),
            patch.object(prune, "gh_api_json", side_effect=[(0, "", versions), latest]) as read,
            patch.object(prune, "gh_api", return_value=(0, "")) as delete,
            redirect_stdout(io.StringIO()),
        ):
            self.assertEqual(prune.main(), 0)
            read.assert_called_with("/package/versions/1", paginate=False)
            return delete

    def test_only_unchanged_old_image_is_deleted(self):
        self.run_cleanup((0, "", [version(1, "dev-old")])).assert_called_once_with(
            "/package/versions/1", method="DELETE"
        )

    def test_recheck_can_only_remove_candidates(self):
        for current in [
            version(1, "dev-old", "latest"),
            version(1, "dev-old", "dev-new"),
            version(1, "release"),
            version(1),
            version(3, "dev-old"),
        ]:
            self.run_cleanup((0, "", [current])).assert_not_called()
        same = (0, "", [version(1, "dev-old")])
        self.run_cleanup(same, protected={"dev-old"}).assert_not_called()
        self.run_cleanup(same, dry_run=True).assert_not_called()
        self.run_cleanup((1, "missing", None)).assert_not_called()
