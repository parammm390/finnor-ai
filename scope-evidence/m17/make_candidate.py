"""Hand-specified test vector. No calls to the oracle or to FINNOR."""
import json

# Each row is a complete assessment at its own knowledge tick.
columns = ("event due_A hours approval sends effect service gross_usd posted_usd "
           "credit_count adjusted_usd recheck atlas_usd portfolio_usd").split()
rows = [
    ("proposal",2,3,"none",0,"unsent",False,None,None,0,None,False,None,None),
    ("terms",5,3,"superseded",0,"unsent",False,None,None,0,None,False,None,None),
    ("capacity",5,5,"new-required",0,"unsent",False,None,None,0,None,False,None,None),
    ("revoke",5,5,"withdrawn",0,"unsent",False,None,None,0,None,False,None,None),
    ("timeout",5,5,"fresh-R-17",1,"unknown",False,None,None,0,None,False,None,None),
    ("observe",5,5,"spent",1,"readiness-only",False,None,None,0,None,False,None,None),
    ("settle",5,5,"spent",1,"readiness-only",False,150000,None,0,None,False,None,None),
    ("operate",5,5,"spent",1,"readiness-only",True,150000,None,0,None,False,None,None),
    ("book",5,5,"spent",1,"readiness-only",True,150000,150000,0,150000,False,88000,247000),
    ("credit",5,5,"spent",1,"readiness-only",True,150000,150000,1,130000,True,68000,227000),
    ("reject",5,5,"spent",1,"readiness-only",True,150000,150000,1,130000,True,None,None)
]
base = [["B",1],["C",2],["D",3]]
joint = base + [["A",4]]
out = {
    "plans":[{"name":name,"starts":base,"usd":159000} for name in ("neither","hours","window")]
             + [{"name":"both","starts":joint,"usd":247000}],
    "downside_usd":[-51200,-1800], "optional_usd":[0,0], "replan":joint,
    "events":[dict(tick=i, **dict(zip(columns,row,strict=True)), cash_change_usd=None,
                   verified_profit_usd=None, owner_distribution_usd=None, learning=False, release=False)
              for i,row in enumerate(rows,1)],
    "readback":{"at":6,"independent":True,"target":"R-17",
                "matched":["account","original-request","record","field","version"]},
    "recipients":{"Atlas":["A"],"Beacon":["B","C","D"]},
    "accounting":{"offers":{"B":"timely","C":"timely","D":"missing"},"eligible":3,"timely":2}}
print(json.dumps(out,indent=2))
