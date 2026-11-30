#!/usr/bin/env python3
"""uv run --with reportlab --with pillow python scripts/create-inbound-fixtures.py --out .local/g1-fixtures"""
from pathlib import Path
import json,secrets,hashlib
from PIL import Image,ImageDraw,ImageFont
from reportlab.pdfgen import canvas
import argparse
a=argparse.ArgumentParser(description='生成 G1 合成图片/PDF，预期清单不能放入模型可读目录')
a.add_argument('--out',required=True)
a.add_argument('--jpeg',action='store_true')
args=a.parse_args()
p=Path(args.out);p.mkdir(parents=True,exist_ok=True)
image_code=secrets.token_hex(5).upper(); pdf_code=secrets.token_hex(5).upper()
im=Image.new('RGB',(1000,650),'white');d=ImageDraw.Draw(im);font=next((str(x) for x in [Path('/System/Library/Fonts/Supplemental/Arial.ttf'),Path('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf')] if x.exists()),None);f=ImageFont.truetype(font,42) if font else ImageFont.load_default(size=42)
d.text((70,50),'SYNTHETIC IMAGE CONTENT TEST',font=f,fill='black');d.text((70,130),'Reference: '+image_code,font=f,fill='black')
for x in [100,300,500]:d.rectangle((x,260,x+100,360),fill='#1255bb')
d.text((70,470),'Count the BLUE squares above.',font=f,fill='black');image_file='sample.jpg' if args.jpeg else 'sample.png';im.save(p/image_file)
c=canvas.Canvas(str(p/'sample.pdf'));c.setTitle('Synthetic document');c.setFont('Helvetica-Bold',22);c.drawString(60,760,'SYNTHETIC PDF CONTENT TEST');c.setFont('Helvetica',18);c.drawString(60,700,'Reference: '+pdf_code);c.drawString(60,650,'The pilot budget is 742 units.');c.drawString(60,600,'This is a synthetic fixture, not a business decision.');c.save()
r={'image':{'file':image_file,'code':image_code,'blue_squares':3},'pdf':{'file':'sample.pdf','code':pdf_code,'budget':742}}
for v in r.values():v['sha256']=hashlib.sha256((p/v['file']).read_bytes()).hexdigest()
(p/'expected.json').write_text(json.dumps(r,indent=2)+'\n')
