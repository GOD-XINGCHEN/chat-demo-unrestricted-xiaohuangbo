#!/usr/bin/env python3
"""从仓库根目录的 logo.png 生成桌面端全套图标（2.7.78）。

用法：
    python3 scripts/build-icons.py

需要 Pillow：
    python3 -m pip install --user Pillow

产出（全部提交入库，构建时直接取用，不在 CI 里做图像处理）：
    desktop/icon.png                                    512×512 主图
    desktop/icons/hicolor/<N>x<N>/apps/
        deepseek-unrestricted-desktop.png               Linux 图标主题 7 档
    desktop/icon.ico                                    Windows 图标（7 尺寸，PE 资源 + 安装包共用）
    desktop/icon.icns                                   macOS 图标（7 元素，.icns 容器内嵌 PNG）

设计约定：白底方形，图形占画布 82% 居中留白。改 logo.png 后重跑本脚本即可。
"""

from __future__ import annotations

import io
import os
import struct
import sys

try:
    from PIL import Image
except ImportError:  # pragma: no cover - 环境缺依赖时给出可执行提示
    sys.exit('缺少 Pillow：python3 -m pip install --user Pillow')

# 仓库根 = 本脚本的上一级
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'logo.png')

CONTENT_RATIO = 0.82  # 图形占画布比例
MASTER = 1024         # 主图边长（下采样源）
ICON_NAME = 'deepseek-unrestricted-desktop'

HICOLOR_SIZES = (16, 32, 48, 64, 128, 256, 512)
ICO_SIZES = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
# .icns 元素类型 → 像素边长（icp4/icp5/icp6 是 16/32/64，ic07..ic10 是 128/256/512/1024）
ICNS_TYPES = (
    ('icp4', 16),
    ('icp5', 32),
    ('icp6', 64),
    ('ic07', 128),
    ('ic08', 256),
    ('ic09', 512),
    ('ic10', 1024),
)

PNG_MAGIC = b'\x89PNG\r\n\x1a\n'


def build_ico(master: Image.Image, sizes: list[tuple[int, int]]) -> bytes:
    """拼 Windows .ico：每个条目用 **BMP/DIB** 而不是 PNG。

    PIL 保存 ICO 时一律用 PNG 压缩，但 ICO 规范里 PNG 条目只有 256×256 被普遍接受；
    更小的尺寸用 PNG 会让资源编译器（Blood 的 PE 嵌入、NSIS）行为不可靠。
    所以这里手写条目：BITMAPINFOHEADER（高度写 2 倍）+ 底向上的 32bpp BGRA XOR 位图
    + 1bpp AND 掩码（32bpp 有逐像素 alpha，掩码全 0 即可）。
    """
    images = []
    for width, height in sizes:
        images.append((width, height, master.resize((width, height), Image.LANCZOS).convert('RGBA')))

    payloads = []
    for width, height, image in images:
        pixels = image.load()
        # XOR 位图：底向上，BGRA
        xor = bytearray()
        for y in range(height - 1, -1, -1):
            for x in range(width):
                r, g, b, a = pixels[x, y]
                xor += bytes((b, g, r, a))
        # AND 掩码：1bpp，每行按 4 字节对齐，底向上；32bpp 下全 0
        mask_row = ((width + 31) // 32) * 4
        and_mask = bytes(mask_row * height)
        header = struct.pack(
            '<IiiHHIIiiII',
            40,            # biSize
            width,         # biWidth
            height * 2,    # biHeight（XOR + AND）
            1,             # biPlanes
            32,            # biBitCount
            0,             # biCompression = BI_RGB
            len(xor) + len(and_mask),
            0, 0, 0, 0,
        )
        payloads.append(header + bytes(xor) + and_mask)

    # 目录：6 字节头 + 每项 16 字节
    offset = 6 + 16 * len(payloads)
    entries = bytearray()
    for (width, height, _), payload in zip(images, payloads):
        entries += struct.pack(
            '<BBBBHHII',
            width % 256,      # 256 记作 0
            height % 256,
            0,                # 调色板色数
            0,                # 保留
            1,                # 位平面
            32,               # 每像素位数
            len(payload),
            offset,
        )
        offset += len(payload)

    return struct.pack('<HHH', 0, 1, len(payloads)) + bytes(entries) + b''.join(payloads)


def build_master() -> Image.Image:
    """把 logo 等比缩放进 MASTER×MASTER 的白底画布并居中。"""
    logo = Image.open(SRC).convert('RGB')
    canvas = Image.new('RGB', (MASTER, MASTER), (255, 255, 255))
    target = int(MASTER * CONTENT_RATIO)
    width, height = logo.size
    scale = target / max(width, height)
    new_w, new_h = max(1, round(width * scale)), max(1, round(height * scale))
    logo = logo.resize((new_w, new_h), Image.LANCZOS)
    canvas.paste(logo, ((MASTER - new_w) // 2, (MASTER - new_h) // 2))
    return canvas


def write_png(master: Image.Image, size: int, path: str) -> int:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    master.resize((size, size), Image.LANCZOS).save(path, 'PNG', optimize=True)
    return os.path.getsize(path)


def build_icns(master: Image.Image) -> bytes:
    """拼 .icns 容器：'icns' + 总长，之后每项 = 4 字节类型 + 长度(含 8 字节头) + PNG。"""
    chunks = []
    for kind, size in ICNS_TYPES:
        buf = io.BytesIO()
        master.resize((size, size), Image.LANCZOS).save(buf, 'PNG', optimize=True)
        data = buf.getvalue()
        chunks.append(kind.encode('ascii') + struct.pack('>I', len(data) + 8) + data)
    body = b''.join(chunks)
    return b'icns' + struct.pack('>I', len(body) + 8) + body


def verify_icns(blob: bytes) -> list[str]:
    """自检：头、总长、每个元素的长度与 PNG 魔数。"""
    if blob[:4] != b'icns':
        raise SystemExit('icns 头不对')
    if struct.unpack('>I', blob[4:8])[0] != len(blob):
        raise SystemExit('icns 总长字段与实际不符')
    offset, kinds = 8, []
    while offset < len(blob):
        kind = blob[offset : offset + 4].decode('ascii')
        length = struct.unpack('>I', blob[offset + 4 : offset + 8])[0]
        if length < 8 or offset + length > len(blob):
            raise SystemExit(f'{kind} 长度非法')
        if blob[offset + 8 : offset + 16] != PNG_MAGIC:
            raise SystemExit(f'{kind} 里不是 PNG')
        kinds.append(kind)
        offset += length
    return kinds


def main() -> None:
    if not os.path.exists(SRC):
        sys.exit(f'找不到 {SRC}')

    master = build_master()
    desktop = os.path.join(ROOT, 'desktop')
    print(f'==> 源图 {SRC}（{Image.open(SRC).size[0]}×{Image.open(SRC).size[1]}）')

    size = write_png(master, 512, os.path.join(desktop, 'icon.png'))
    print(f'  desktop/icon.png                         512×512  {size} 字节')

    for px in HICOLOR_SIZES:
        path = os.path.join(
            desktop, 'icons', 'hicolor', f'{px}x{px}', 'apps', f'{ICON_NAME}.png'
        )
        size = write_png(master, px, path)
        print(f'  hicolor {px:3d}×{px:<3d}                        {size} 字节')

    ico_path = os.path.join(desktop, 'icon.ico')
    ico = build_ico(master, ICO_SIZES)
    with open(ico_path, 'wb') as handle:
        handle.write(ico)
    print(f'  desktop/icon.ico                          {len(ICO_SIZES)} 尺寸  {os.path.getsize(ico_path)} 字节')

    icns = build_icns(master)
    kinds = verify_icns(icns)
    with open(os.path.join(desktop, 'icon.icns'), 'wb') as handle:
        handle.write(icns)
    print(f'  desktop/icon.icns                         {len(kinds)} 元素  {len(icns)} 字节')
    print(f'    icns 元素：{" ".join(kinds)}')

    print('\n✔ 图标已生成')


if __name__ == '__main__':
    main()
