"""Private object transport. Inventory pages come from PostgreSQL, bytes from Storage."""

import base64
import hashlib
import re
from urllib.parse import quote
from urllib.request import Request, build_opener

from cloud_ops import BUCKETS
from production_authority import canonical, require
from production_relational import _no_credentials
from secure_transport import NoRedirect

PAGE = 500


def inventory(query):
    settings = query("""BEGIN READ ONLY;
SELECT jsonb_build_object('buckets', (SELECT jsonb_agg(jsonb_build_object(
  'id',id,'name',name,'public',public,'limit',file_size_limit,'mime',allowed_mime_types))
  FROM storage.buckets), 'pending', EXISTS(SELECT FROM storage.s3_multipart_uploads));
COMMIT;""")
    buckets = settings['buckets']
    require(
        settings['pending'] is False
        and len(buckets) == len(BUCKETS)
        and {b['id'] for b in buckets} == set(BUCKETS),
        'Unexpected buckets or unfinished upload.',
    )
    for b in buckets:
        limit, types = BUCKETS[b['id']]
        require(
            b['public'] is False
            and b['name'] == b['id']
            and b['limit'] == limit
            and set(b['mime']) == set(types),
            'Private bucket policy mismatch.',
        )
    result = {}
    while True:
        page = query(f"""BEGIN READ ONLY;
SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY o.bucket_id COLLATE "C",o.name COLLATE "C"),'[]')
FROM (SELECT bucket_id,name,id,version,updated_at,metadata,user_metadata,owner_id
      FROM storage.objects ORDER BY bucket_id COLLATE "C", name COLLATE "C"
      LIMIT {PAGE} OFFSET {len(result)}) o;
COMMIT;""")
        require(type(page) is list and len(page) <= PAGE, 'Invalid object page.')
        for row in page:
            bucket, path = row['bucket_id'], row['name']
            require(
                bucket in BUCKETS
                and (bucket, path) not in result
                and safe_path(path)
                and row['owner_id'] is None,
                'Unmapped object, owner or unstable page.',
            )
            meta = row['metadata']
            limit, types = BUCKETS[bucket]
            require(
                type(meta['size']) is int
                and 0 <= meta['size'] <= limit
                and meta['mimetype'] in types
                and isinstance(row['user_metadata'] or {}, dict)
                and re.fullmatch(r'(?:max-age=)?[0-9]+', meta.get('cacheControl', 'max-age=3600')),
                'Object metadata needs review.',
            )
            _no_credentials(row['user_metadata'])
            result[bucket, path] = row
        if len(page) < PAGE:
            return result


def safe_path(path):
    return (
        isinstance(path, str)
        and path
        and '\\' not in path
        and not re.search(r'[\x00-\x1f\x7f]', path)
        and all(part not in ('', '.', '..') for part in path.split('/'))
    )


def attributes(row):
    meta = row['metadata']
    return dict(
        size=meta['size'],
        mime=meta['mimetype'],
        metadata=row['user_metadata'] or {},
        cache=meta.get('cacheControl', 'max-age=3600'),
    )


class Objects:
    batch = None

    def __init__(self, owner, project, key, destination):
        expected = owner.ref if destination else owner.policy['qa_project_ref']
        require(project == expected and owner.verified and key, 'Wrong Storage project.')
        self.base = 'https://' + project + '.supabase.co/storage/v1/object/'
        self.headers = {'apikey': key}
        if not key.startswith('sb_secret_'):
            self.headers['Authorization'] = 'Bearer ' + key
        self.owner, self.destination = owner, destination

    def transfer(self, key, attrs, data=None):
        bucket, path = key
        require(bucket in BUCKETS and safe_path(path), 'Untrusted Storage path.')
        put = data is not None
        headers = dict(self.headers)
        if put:
            require(
                self.destination
                and len(data) == attrs['size']
                and hashlib.sha256(data).hexdigest() == attrs['sha256'],
                'Refusing unsafe upload.',
            )
            headers.update(
                {'Content-Type': attrs['mime'], 'Cache-Control': attrs['cache'], 'x-upsert': 'false'}
            )
            if attrs['metadata']:
                headers['x-metadata'] = base64.b64encode(canonical(attrs['metadata'])).decode()
        scope = 'production' if self.destination else 'QA'
        if self.batch is None:
            self.owner.confirm(
                ('create private object in ' if put else 'download private object from ') + scope,
                [bucket, path, attrs],
                paid=True,
            )
        else:
            self.batch.consume(self.base, 'POST' if put else 'GET', key, attrs)
        req = Request(
            self.base + bucket + '/' + quote(path, safe='/'),
            data=data,
            method='POST' if put else 'GET',
            headers=headers,
        )
        with build_opener(NoRedirect).open(req, timeout=120) as response:
            require(response.status in (200, 201), 'Storage transfer failed.')
            if not put:
                value = response.read(attrs['size'] + 1)
                require(len(value) == attrs['size'], 'Truncated or oversized object.')
                return value


def read_index(query, objects, write=None):
    first = inventory(query)
    batch = getattr(objects, 'batch', None)
    if batch is not None and batch.source_pin:
        from production_batch import inventory_digest
        require(inventory_digest(first) == batch.source_pin, 'Source inventory drift.')
    index = {}
    for key, row in sorted(first.items()):
        attrs = attributes(row)
        value = objects.transfer(key, attrs)
        index[key] = dict(**attrs, sha256=hashlib.sha256(value).hexdigest())
        if write:
            write(key, value)
    require(first == inventory(query), 'Object inventory changed during read.')
    return index
