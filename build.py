"""Build the XPI directly from readable source; no dependencies."""
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED
import json, hashlib
root=Path(__file__).resolve().parent
src=root/'src'
version=json.loads((src/'manifest.json').read_text(encoding='utf-8'))['version']
out=root/f'Automatic-EML-Saver-{version}.xpi'
with ZipFile(out,'w') as archive:
    for file in sorted(src.rglob('*')):
        if file.is_file():
            info=ZipInfo(file.relative_to(src).as_posix(),date_time=(2020,1,1,0,0,0))
            info.compress_type=ZIP_DEFLATED
            archive.writestr(info,file.read_bytes())
print(out.name, hashlib.sha256(out.read_bytes()).hexdigest())
