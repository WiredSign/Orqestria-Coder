"""Refresh reviewed PDF Studio resources. Development only; rendering never downloads anything."""
from pathlib import Path, PurePosixPath
import hashlib
import io
import json
import re
import tarfile
import urllib.request

ROOT = Path(__file__).resolve().parents[1] / 'packages/server/src/documents/assets'
PIN = '94dcb990edb36311ef85162baa26e4a8205e0bf0'
SANS_PIN = '87b37a2daaed80fcb8e8ccb0085c4d72ddade12e'
manifest = {'fonts': [], 'packages': [], 'licenses': []}


def get(url):
    with urllib.request.urlopen(url, timeout=45) as response:
        return response.read(24 * 1024 * 1024)


def save(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


font_urls = {
    **{f'SourceSans3-{style}.ttf': f'https://raw.githubusercontent.com/adobe-fonts/source-sans/{SANS_PIN}/TTF/SourceSans3-{style}.ttf' for style in ['Regular', 'Bold', 'It', 'Semibold']},
    **{name: f'https://raw.githubusercontent.com/typst/typst-assets/{PIN}/files/fonts/{name}' for name in ['LibertinusSerif-Regular.otf', 'LibertinusSerif-Bold.otf', 'LibertinusSerif-Italic.otf', 'DejaVuSansMono.ttf', 'NewCMMath-Regular.otf']},
}
for name, url in font_urls.items():
    data = get(url)
    save(ROOT / 'fonts' / name, data)
    manifest['fonts'].append({'file': name, 'url': url, 'sha256': hashlib.sha256(data).hexdigest()})

for name, url in {
    'SourceSans3-LICENSE.md': f'https://raw.githubusercontent.com/adobe-fonts/source-sans/{SANS_PIN}/LICENSE.md',
    'TypstAssets-LICENSE': f'https://raw.githubusercontent.com/typst/typst-assets/{PIN}/LICENSE',
    'Libertinus-OFL.txt': 'https://raw.githubusercontent.com/alerque/libertinus/master/OFL.txt',
    'DejaVu-LICENSE': 'https://raw.githubusercontent.com/dejavu-fonts/dejavu-fonts/master/LICENSE',
    'NewCM-GUST-LICENSE.txt': 'https://tug.org/fonts/licenses/GUST-FONT-LICENSE.txt',
}.items():
    data = get(url)
    save(ROOT / 'fonts' / name, data)
    manifest['licenses'].append({'file': name, 'url': url, 'sha256': hashlib.sha256(data).hexdigest()})

pending = [('cetz', '0.3.4'), ('lilaq', '0.3.0'), ('fletcher', '0.5.7')]
seen = set()
while pending:
    name, version = pending.pop(0)
    if (name, version) in seen:
        continue
    seen.add((name, version))
    if len(seen) > 20:
        raise RuntimeError('Unexpected package expansion')
    url = f'https://packages.typst.org/preview/{name}-{version}.tar.gz'
    data = get(url)
    with tarfile.open(fileobj=io.BytesIO(data)) as archive:
        total = 0
        for member in archive.getmembers():
            path = PurePosixPath(member.name)
            if member.isdir():
                continue
            if not member.isfile() or path.is_absolute() or '..' in path.parts or member.size > 5 * 1024 * 1024:
                raise RuntimeError(f'Unsafe archive member: {member.name}')
            total += member.size
            if total > 25 * 1024 * 1024:
                raise RuntimeError('Package is too large')
            content = archive.extractfile(member).read()
            save(ROOT / 'packages' / 'preview' / name / version / str(path), content)
            if path.suffix == '.typ':
                pending.extend(re.findall(r'@preview/([a-z][a-z0-9-]*):([0-9]+\.[0-9]+\.[0-9]+)', content.decode('utf-8')))
    manifest['packages'].append({'name': name, 'version': version, 'url': url, 'sha256': hashlib.sha256(data).hexdigest()})
    print(name, version)
save(ROOT / 'manifest.json', (json.dumps(manifest, indent=2) + '\n').encode())
