# Turns an uploaded file into text the main agent can read. Runs inside the
# sandbox, because the file is not trusted: python3 -I - <file> <text file>
# with this script on stdin. Uses the standard library, and pdftotext for PDF.
# Writes the text, puts the pictures of a Word or PowerPoint file next to it,
# and prints one line of JSON: {kind, chars, images, note}.
import html.parser
import json
import os
import re
import subprocess
import sys
import zipfile
from datetime import datetime, timedelta
from xml.etree import ElementTree as ET

MAX_CHARS = 2_000_000
MAX_PART = 150_000_000
MAX_IMAGES = 100
MAX_IMAGE_BYTES = 200_000_000
IMAGES = {'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'tif', 'tiff', 'heic', 'ico', 'avif'}
MEDIA = {'mp4', 'mov', 'webm', 'avi', 'mkv', 'mp3', 'wav', 'm4a', 'ogg', 'flac'}


class Unreadable(Exception):
    pass


def local(e):
    return e.tag.rsplit('}', 1)[-1] if isinstance(e.tag, str) else ''


def attr(e, name):
    for k, v in e.attrib.items():
        if k.rsplit('}', 1)[-1] == name:
            return v
    return None


def child(e, *path):
    for name in path:
        e = next((c for c in e if local(c) == name), None) if e is not None else None
    return e


def row_text(cells):
    return '| ' + ' | '.join(c.strip().replace('\n', '<br>').replace('|', '\\|') for c in cells) + ' |'


def table_text(rows):
    rows = [r for r in rows if any(c.strip() for c in r)]
    if not rows:
        return ''
    # A table of one cell is a box around text.
    if all(len(r) == 1 for r in rows):
        return '\n\n'.join(r[0].strip() for r in rows)
    wide = max(len(r) for r in rows)
    lines = [row_text(r + [''] * (wide - len(r))) for r in rows]
    return '\n'.join([lines[0], '|' + ' --- |' * wide, *lines[1:]])


class Office:
    """A docx, pptx or xlsx: a zip of XML parts that point at each other."""

    def __init__(self, src, out):
        self.zip = zipfile.ZipFile(src)
        self.names = set(self.zip.namelist())
        self.folder = re.sub(r'\.txt$', '', out) + '.files'
        self.saved = {}
        self.bytes = 0

    def raw(self, name):
        if self.zip.getinfo(name).file_size > MAX_PART:
            raise Unreadable('文件展开以后太大了')
        return self.zip.read(name)

    def xml(self, name):
        return ET.fromstring(self.raw(name)) if name in self.names else None

    def rels(self, part):
        folder, base = os.path.split(part)
        root = self.xml(f'{folder}/_rels/{base}.rels' if folder else f'_rels/{base}.rels')
        out = {}
        for r in root if root is not None else ():
            target = r.get('Target') or ''
            if r.get('TargetMode') != 'External':
                target = target[1:] if target.startswith('/') else os.path.normpath(os.path.join(folder, target))
            out[r.get('Id')] = (target, (r.get('Type') or '').rsplit('/', 1)[-1])
        return out

    def main(self, fallback):
        return next((t for t, kind in self.rels('').values() if kind == 'officeDocument' and t in self.names), fallback)

    def image(self, name):
        """Saves a picture and returns how the text mentions it."""
        if name in self.saved:
            return self.saved[name]
        ext = name.rsplit('.', 1)[-1].lower()
        if name not in self.names:
            return ''
        size = self.zip.getinfo(name).file_size
        if ext not in IMAGES or len(self.saved) >= MAX_IMAGES or self.bytes + size > MAX_IMAGE_BYTES:
            return '[图片]'
        self.bytes += size
        os.makedirs(self.folder, exist_ok=True)
        path = os.path.join(self.folder, f'image{len(self.saved) + 1}.{ext}')
        with open(path, 'wb') as f:
            f.write(self.zip.read(name))
        self.saved[name] = f'[图片：{path}]'
        return self.saved[name]


CHINESE = '零一二三四五六七八九十'


def in_words(n):
    if n <= 10:
        return CHINESE[n]
    if n < 100:
        return (CHINESE[n // 10] if n >= 20 else '') + '十' + (CHINESE[n % 10] if n % 10 else '')
    return str(n)


def numeral(n, kind):
    if kind in ('lowerLetter', 'upperLetter'):
        letter = chr(97 + (n - 1) % 26)
        return letter.upper() if kind == 'upperLetter' else letter
    if kind in ('lowerRoman', 'upperRoman'):
        out = ''
        for v, r in ((100, 'c'), (90, 'xc'), (50, 'l'), (40, 'xl'), (10, 'x'), (9, 'ix'), (5, 'v'), (4, 'iv'), (1, 'i')):
            while n >= v:
                out, n = out + r, n - v
        return out.upper() if kind == 'upperRoman' else out
    return in_words(n) if kind.startswith(('chinese', 'ideograph', 'japaneseCounting')) else str(n)


class Word(Office):
    def text(self):
        part = self.main('word/document.xml')
        root = self.xml(part)
        body = child(root, 'body') if root is not None else None
        if body is None:
            raise Unreadable('不是能读的 Word 文件')
        self.links = self.rels(part)
        self.read_styles()
        self.read_numbers()
        out = '\n\n'.join(b for b in self.blocks(body) if b.strip())
        # Items of one list belong together.
        item = r'[ ]*(?:-|[^\s#|]{1,8}[.、)）]) '
        out = re.sub(rf'(?m)^({item}.*)\n\n(?={item})', r'\1\n', out)
        return out + self.comments()

    def read_styles(self):
        self.levels, self.style_num = {}, {}
        root = self.xml('word/styles.xml')
        for s in root if root is not None else ():
            if local(s) != 'style':
                continue
            sid, name = attr(s, 'styleId'), child(s, 'name')
            m = re.match(r'(?:heading|标题) ?(\d)$', (attr(name, 'val') or '').lower()) if name is not None else None
            lvl = child(s, 'pPr', 'outlineLvl')
            if m or (name is not None and (attr(name, 'val') or '').lower() == 'title'):
                self.levels[sid] = int(m[1]) if m else 1
            elif lvl is not None and (attr(lvl, 'val') or '9') < '9':
                self.levels[sid] = int(attr(lvl, 'val')) + 1
            num = child(s, 'pPr', 'numPr')
            if num is not None:
                self.style_num[sid] = num

    def read_numbers(self):
        self.lists, self.counts = {}, {}
        root = self.xml('word/numbering.xml')
        kinds = {}
        for a in root if root is not None else ():
            if local(a) == 'abstractNum':
                levels = {}
                for lv in a:
                    if local(lv) == 'lvl':
                        get = lambda n, d: attr(child(lv, n), 'val') or d if child(lv, n) is not None else d
                        levels[int(attr(lv, 'ilvl') or 0)] = (get('numFmt', 'decimal'), get('lvlText', ''), int(get('start', '1')))
                kinds[attr(a, 'abstractNumId')] = levels
            elif local(a) == 'num' and child(a, 'abstractNumId') is not None:
                ref = attr(child(a, 'abstractNumId'), 'val')
                self.lists[attr(a, 'numId')] = (ref, kinds.get(ref, {}))

    def number(self, p, style):
        """The number or dot Word draws in front of a paragraph, with its depth."""
        own = child(p, 'pPr', 'numPr')
        based = self.style_num.get(style)
        if own is None and based is None:
            return None
        pick = lambda n: next((attr(child(x, n), 'val') for x in (own, based) if x is not None and child(x, n) is not None), None)
        num, depth = pick('numId'), int(pick('ilvl') or (self.levels.get(style, 1) - 1 if own is None else 0))
        if num in (None, '0') or num not in self.lists:
            return None
        ref, levels = self.lists[num]
        kind, text, start = levels.get(depth, ('bullet', '', 1))
        if kind in ('bullet', 'none'):
            return '', depth
        seen = self.counts.setdefault(ref, {})
        seen[depth] = seen.get(depth, start - 1) + 1
        for deeper in [d for d in seen if d > depth]:
            del seen[deeper]
        put = lambda m: numeral(seen.get(int(m[1]) - 1, levels.get(int(m[1]) - 1, ('', '', 1))[2]), levels.get(int(m[1]) - 1, ('decimal',))[0])
        return re.sub(r'%(\d)', put, text), depth

    def blocks(self, e):
        for c in e:
            kind = local(c)
            if kind == 'p':
                yield self.paragraph(c)
            elif kind == 'tbl':
                yield self.table(c)
            elif kind in ('sdt', 'sdtContent', 'customXml', 'ins', 'moveTo', 'AlternateContent', 'Choice'):
                yield from self.blocks(c)

    def paragraph(self, p):
        said = self.inline(p).strip()
        if not said:
            return ''
        style = child(p, 'pPr', 'pStyle')
        style = attr(style, 'val') if style is not None else None
        level = self.levels.get(style)
        mark = self.number(p, style)
        if level:
            return f"{'#' * min(level, 6)} {mark[0] + ' ' if mark and mark[0] else ''}{said}"
        if mark:
            return f"{'  ' * mark[1]}{mark[0] or '-'} {said}"
        return said

    def table(self, t):
        rows = []
        for r in t.iter():
            if local(r) == 'tr':
                rows.append(['\n'.join(b for b in self.blocks(c) if b.strip()) for c in r if local(c) == 'tc'])
        return table_text(rows)

    def inline(self, e):
        out = []
        for c in e:
            kind = local(c)
            if kind == 't':
                out.append(c.text or '')
            elif kind == 'tab':
                out.append('\t')
            elif kind in ('br', 'cr'):
                out.append('\n')
            elif kind == 'noBreakHyphen':
                out.append('-')
            # Deleted text, field codes, and the copy for old versions of Word.
            elif kind in ('pPr', 'rPr', 'del', 'moveFrom', 'instrText', 'Fallback'):
                continue
            elif kind in ('blip', 'imagedata'):
                target = self.links.get(attr(c, 'embed') or attr(c, 'id') or '')
                out.append(self.image(target[0]) if target else '')
            elif kind == 'commentReference':
                out.append(f"[批注{attr(c, 'id')}]")
            elif kind == 'txbxContent':
                out.append('\n' + '\n'.join(b for b in self.blocks(c) if b.strip()) + '\n')
            else:
                out.append(self.inline(c))
        return ''.join(out)

    def comments(self):
        root = self.xml('word/comments.xml')
        said = []
        for c in root if root is not None else ():
            words = ' '.join(b for b in self.blocks(c) if b.strip())
            if words:
                said.append(f"- [批注{attr(c, 'id')}] {attr(c, 'author') or ''}：{words}")
        return '\n\n## 批注\n\n' + '\n'.join(said) if said else ''


class Slides(Office):
    def text(self):
        part = self.main('ppt/presentation.xml')
        root, links = self.xml(part), self.rels(part)
        if root is None:
            raise Unreadable('不是能读的 PowerPoint 文件')
        order = []
        for s in root.iter():
            if local(s) == 'sldId':
                # Two attributes are called id: the one with a namespace points at the slide.
                ref = next((v for k, v in s.attrib.items() if k.startswith('{') and k.endswith('}id')), '')
                if ref in links:
                    order.append(links[ref][0])
        out = []
        for i, slide in enumerate(order, 1):
            page = self.xml(slide)
            if page is None:
                continue
            self.links = self.rels(slide)
            lines = [x for x in self.shapes(page) if x.strip()]
            for target, kind in self.links.values():
                notes = self.xml(target) if kind == 'notesSlide' else None
                if notes is not None:
                    said = ' '.join(self.lines(b) for b in notes.iter() if local(b) == 'txBody').strip()
                    if said and not said.isdigit():
                        lines.append(f'备注：{said}')
            out.append(f'## 第 {i} 页\n\n' + '\n\n'.join(lines))
        return '\n\n'.join(out)

    def lines(self, body):
        said = []
        for p in body:
            if local(p) == 'p':
                said.append(''.join((t.text or '') if local(t) == 't' else '\n' for t in p.iter() if local(t) in ('t', 'br')))
        return '\n'.join(x for x in said if x.strip())

    def shapes(self, e):
        for c in e:
            kind = local(c)
            if kind == 'txBody':
                yield self.lines(c)
            elif kind == 'tbl':
                yield table_text([[self.lines(b) for x in r if local(x) == 'tc' for b in x if local(b) == 'txBody'] for r in c if local(r) == 'tr'])
            elif kind == 'blip':
                target = self.links.get(attr(c, 'embed') or '')
                yield self.image(target[0]) if target else ''
            elif kind != 'Fallback':
                yield from self.shapes(c)


class Sheets(Office):
    def text(self):
        part = self.main('xl/workbook.xml')
        root, links = self.xml(part), self.rels(part)
        if root is None:
            raise Unreadable('不是能读的 Excel 文件')
        folder = os.path.dirname(part)
        self.strings = []
        shared = self.xml(f'{folder}/sharedStrings.xml')
        for s in shared if shared is not None else ():
            # rPh is the reading written above a character.
            self.strings.append(self.rich(s))
        self.read_formats(self.xml(f'{folder}/styles.xml'))
        flag = child(root, 'workbookPr')
        self.epoch = datetime(1904, 1, 1) if flag is not None and attr(flag, 'date1904') in ('1', 'true') else datetime(1899, 12, 30)
        out, size = [], 0
        for s in root.iter():
            if local(s) != 'sheet':
                continue
            ref = next((v for k, v in s.attrib.items() if k.startswith('{') and k.endswith('}id')), '')
            target = links.get(ref, ('', ''))[0]
            if target not in self.names or 'worksheets' not in target:
                continue
            rows = []
            for r in self.rows(target):
                rows.append(r)
                size += sum(map(len, r))
                if size > MAX_CHARS:
                    break
            hidden = '（隐藏的表）' if s.get('state') in ('hidden', 'veryHidden') else ''
            out.append(f"## {s.get('name')}{hidden}\n\n{table_text(rows) or '（空）'}")
        pictures = [self.image(n) for n in sorted(self.names) if n.startswith(f'{folder}/media/')]
        return '\n\n'.join(out + (['## 表里的图片\n\n' + '\n'.join(pictures)] if pictures else []))

    def rich(self, e):
        return ''.join((t.text or '') for c in e if local(c) != 'rPh' for t in c.iter() if local(t) == 't')

    def read_formats(self, root):
        self.dates = set()
        if root is None:
            return
        own = {attr(f, 'numFmtId'): re.sub(r'"[^"]*"|\[[^\]]*\]|\\.', '', attr(f, 'formatCode') or '') for f in root.iter() if local(f) == 'numFmt'}
        xfs = child(root, 'cellXfs')
        for i, xf in enumerate(xfs if xfs is not None else ()):
            f = attr(xf, 'numFmtId') or '0'
            if re.search('[ymdhs年月日]', own[f].lower()) if f in own else int(f) in {*range(14, 23), *range(27, 37), *range(45, 48), *range(50, 59)}:
                self.dates.add(str(i))

    def value(self, c):
        kind, v = c.get('t'), child(c, 'v')
        if kind == 'inlineStr':
            inner = child(c, 'is')
            return self.rich(inner) if inner is not None else ''
        raw = (v.text or '') if v is not None else ''
        if kind == 's':
            return self.strings[int(raw)] if raw.isdigit() and int(raw) < len(self.strings) else ''
        if kind == 'b':
            return 'TRUE' if raw == '1' else 'FALSE'
        if kind in (None, 'n') and raw:
            try:
                n = float(raw)
            except ValueError:
                return raw
            if c.get('s') in self.dates and 0 < n < 2_958_466:
                at = self.epoch + timedelta(days=n)
                at = (at + timedelta(milliseconds=500)).replace(microsecond=0)
                return at.strftime('%H:%M:%S') if n < 1 else at.strftime('%Y-%m-%d' if at.time() == datetime.min.time() else '%Y-%m-%d %H:%M')
            return str(int(n)) if n == int(n) and abs(n) < 1e15 else repr(round(n, 10))
        return raw

    def rows(self, name):
        if self.zip.getinfo(name).file_size > MAX_PART * 4:
            raise Unreadable('表格太大了')
        with self.zip.open(name) as f:
            for _, e in ET.iterparse(f):
                if local(e) != 'row':
                    continue
                cells = []
                for c in e:
                    if local(c) != 'c':
                        continue
                    letters = re.match(r'[A-Z]+', c.get('r') or '')
                    at = 0
                    for ch in letters[0] if letters else '':
                        at = at * 26 + ord(ch) - 64
                    cells += [''] * (min(at, 2000) - 1 - len(cells))
                    cells.append(self.value(c))
                while cells and not cells[-1].strip():
                    cells.pop()
                if cells:
                    yield cells
                e.clear()


class Html(html.parser.HTMLParser):
    BLOCKS = {'p', 'div', 'br', 'tr', 'section', 'article', 'ul', 'ol', 'table', 'blockquote', 'pre', 'hr'}

    def __init__(self):
        super().__init__()
        self.out, self.skip = [], 0

    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style', 'noscript', 'template'):
            self.skip += 1
        elif re.fullmatch('h[1-6]', tag):
            self.out.append('\n\n' + '#' * int(tag[1]) + ' ')
        elif tag == 'li':
            self.out.append('\n- ')
        elif tag in ('td', 'th'):
            self.out.append(' | ')
        elif tag in self.BLOCKS:
            self.out.append('\n')

    def handle_endtag(self, tag):
        if tag in ('script', 'style', 'noscript', 'template'):
            self.skip = max(0, self.skip - 1)
        elif tag in self.BLOCKS or re.fullmatch('h[1-6]', tag):
            self.out.append('\n')

    def handle_data(self, data):
        if not self.skip:
            self.out.append(re.sub(r'\s+', ' ', data))


def decode(data):
    if data[:2] in (b'\xff\xfe', b'\xfe\xff'):
        return data.decode('utf-16', 'replace')
    for code in ('utf-8-sig', 'gb18030'):
        try:
            # A cut of the file may end inside a character, a real one does not.
            return data.decode(code)
        except UnicodeDecodeError:
            pass
    return data.decode('utf-8', 'replace')


def pdf(src):
    try:
        run = subprocess.run(['pdftotext', '-layout', '-enc', 'UTF-8', src, '-'], capture_output=True, timeout=50)
    except FileNotFoundError:
        raise Unreadable('沙箱镜像里没有 pdftotext，读不出 PDF 的文字')
    except subprocess.TimeoutExpired:
        raise Unreadable('PDF 太大，50 秒没读完')
    if run.returncode:
        said = run.stderr.decode('utf-8', 'replace')
        raise Unreadable('PDF 有密码' if 'password' in said.lower() else 'PDF 打不开，可能坏了')
    pages = run.stdout.decode('utf-8', 'replace').rstrip('\f').split('\f')
    written = sum(len(re.sub(r'\s', '', p)) for p in pages)
    text = '\n\n'.join(f'## 第 {i} 页\n\n{p.strip(chr(10)).rstrip()}' for i, p in enumerate(pages, 1) if p.strip())
    return text, f'共 {len(pages)} 页，几乎没有文字，像是扫描件或图片' if written < 15 * len(pages) else ''


def extract(src, out):
    ext = src.rsplit('.', 1)[-1].lower() if '.' in os.path.basename(src) else ''
    with open(src, 'rb') as f:
        head = f.read(4096)
    if ext in IMAGES and ext != 'svg':
        return 'image', '', 0, ''
    if ext in MEDIA:
        return 'media', '', 0, ''
    if head.startswith(b'%PDF'):
        text, note = pdf(src)
        return 'pdf', text, 0, note
    if head.startswith(b'\xd0\xcf\x11\xe0'):
        kind = {'doc': 'word', 'docx': 'word', 'xls': 'excel', 'xlsx': 'excel', 'ppt': 'slides', 'pptx': 'slides'}.get(ext, 'other')
        raise Unreadable('旧版 Office 格式，或者加了密码，读不出文字。另存为 docx、xlsx 或 PDF 再传', kind)
    if head.startswith(b'PK'):
        names = set(zipfile.ZipFile(src).namelist())
        for kind, mark, reader in (('word', 'word/', Word), ('slides', 'ppt/', Slides), ('excel', 'xl/', Sheets)):
            if '[Content_Types].xml' in names and any(n.startswith(mark) for n in names):
                doc = reader(src, out)
                return kind, doc.text(), len(doc.saved), ''
        listed = sorted(names)
        return 'archive', f'压缩包里有 {len(listed)} 个文件：\n' + '\n'.join(listed[:2000]), 0, ''
    if b'\0' in head and head[:2] not in (b'\xff\xfe', b'\xfe\xff'):
        return 'other', '', 0, ''
    with open(src, 'rb') as f:
        text = decode(f.read(MAX_CHARS * 4))
    if ext in ('html', 'htm', 'mhtml'):
        page = Html()
        page.feed(text)
        return 'html', re.sub(r'\n[ \n]*\n', '\n\n', ''.join(page.out)).strip(), 0, ''
    return 'text', text, 0, ''


def main():
    src, out = sys.argv[1], sys.argv[2]
    try:
        kind, text, images, note = extract(src, out)
    except Unreadable as e:
        kind, text, images, note = (e.args[1] if len(e.args) > 1 else 'other'), '', 0, e.args[0]
    except (zipfile.BadZipFile, ET.ParseError, KeyError, ValueError, IndexError, NotImplementedError, RuntimeError) as e:
        kind, text, images, note = 'other', '', 0, f'文件读不了，可能坏了（{type(e).__name__}）'
    text = text.replace('\0', '').strip()
    if len(text) > MAX_CHARS:
        text, note = text[:MAX_CHARS], f'太长，只读了前 {MAX_CHARS // 10000} 万字'
    if text:
        os.makedirs(os.path.dirname(out), exist_ok=True)
        with open(out, 'w', encoding='utf-8', newline='\n') as f:
            f.write(text)
    print(json.dumps({'kind': kind, 'chars': len(text), 'images': images, 'note': note}, ensure_ascii=False))


main()
