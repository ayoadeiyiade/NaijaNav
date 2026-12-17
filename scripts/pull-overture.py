import pyarrow.parquet as pq, pyarrow as pa, pyarrow.compute as pc, fsspec, re, urllib.request, time, sys
base="https://overturemapswestus2.blob.core.windows.net/release/"
x=urllib.request.urlopen("https://overturemapswestus2.blob.core.windows.net/release?restype=container&comp=list&prefix=2026-12-16.0/theme%3Dplaces/type%3Dplace/&maxresults=200").read().decode()
files=[base+n for n in re.findall(r'<Name>(.*?)</Name>',x)]
fs=fsspec.filesystem("https")
X0,X1,Y0,Y1=2.6,14.8,4.0,14.0
cols=['id','names.primary','basic_category','taxonomy.primary','bbox.xmin','bbox.ymin','confidence']
out=[]; t=time.time()
for fi,u in enumerate(files):
    pf=pq.ParquetFile(fs.open(u,"rb",block_size=4*2**20)); md=pf.metadata
    idx={md.schema.column(i).path:i for i in range(md.num_columns)}
    kept=0
    for g in range(md.num_row_groups):
        rg=md.row_group(g)
        sx=rg.column(idx['bbox.xmin']).statistics; sy=rg.column(idx['bbox.ymin']).statistics
        if sx is None or sy is None or (sx.max<X0 or sx.min>X1 or sy.max<Y0 or sy.min>Y1): continue
        tb=pf.read_row_group(g,columns=cols)
        tb=pa.table({'id':tb['id'],'names.primary':pc.struct_field(tb['names'],'primary'),'basic_category':tb['basic_category'],'taxonomy':pc.struct_field(tb['taxonomy'],'primary'),'bbox.xmin':pc.struct_field(tb['bbox'],'xmin'),'bbox.ymin':pc.struct_field(tb['bbox'],'ymin'),'confidence':tb['confidence']})
        m=pc.and_(pc.and_(pc.greater_equal(tb['bbox.xmin'],X0),pc.less_equal(tb['bbox.xmin'],X1)),
                  pc.and_(pc.greater_equal(tb['bbox.ymin'],Y0),pc.less_equal(tb['bbox.ymin'],Y1)))
        m=pc.and_(m,pc.is_valid(tb['names.primary']))
        tb=tb.filter(m); kept+=tb.num_rows
        if tb.num_rows: out.append(tb)
    print(fi,len(files),'kept',kept,'t',int(time.time()-t),flush=True)
res=pa.concat_tables(out)
res=res.rename_columns(['id','name','basic_category','taxonomy','lng','lat','confidence'])
pq.write_table(res,'ng_places.parquet',compression='zstd')
print('total',res.num_rows,flush=True)
