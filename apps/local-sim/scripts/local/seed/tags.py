from __future__ import annotations

from local.sqlemit import emit_upsert, q, qe


def emit_tag(tag_id: str, name: str, slug: str, color: str, org_id: str) -> str:
    # refreshing id moves a row seeded under an older id onto this one; TagAssignment follows via ON UPDATE CASCADE
    return emit_upsert(
        "Tag",
        "id name slug color organizationId",
        [q(tag_id), q(name), q(slug), q(color), q(org_id)],
        "organizationId name",
        update="id slug color",
    )


def emit_global_tag(tag_id: str, name: str, slug: str, color: str) -> str:
    """Upsert a global tag (``organizationId`` NULL).

    NULLs are distinct in the composite ``(organizationId, slug)`` key, so the conflict target is the
    ``Tag_global_slug_key`` partial index instead; refreshing ``id`` mirrors :func:`emit_tag`.
    """
    return emit_upsert(
        "Tag",
        "id name slug color organizationId",
        [q(tag_id), q(name), q(slug), q(color), q(None)],
        "slug",
        where='"organizationId" IS NULL',
        update="id name color",
    )


def emit_tag_assign(tag_id: str, obj_type: str, object_sql: str) -> str:
    return emit_upsert(
        "TagAssignment",
        "tagId objectType objectId",
        [q(tag_id), qe(obj_type, "TagObjectType"), object_sql],
        "tagId objectType objectId",
        do_nothing=True,
        updated_at=False,
    )
