import re,threading,time,uuid
PROVIDERS={'turnstile':r'turnstile|challenges\.cloudflare','recaptcha':r'recaptcha|g-recaptcha','hcaptcha':r'hcaptcha|h-captcha','akamai':r'akamai|_abck','datadome':r'datadome','perimeterx':r'perimeterx|px-captcha','cloudflare':r'cf-chl|cloudflare'}
WALLS={'access_denied':r'access denied|forbidden','verify_human':r'verify (you are |that you are )?human','login_wall':r'sign in to continue|log in to continue','consent_wall':r'consent required|cookie consent'}
def detect_page_state(text='',html='',status=None):
 hay=f'{text} {html}'.lower(); provider=next((p for p,x in PROVIDERS.items() if re.search(x,hay)),None); wall=next((p for p,x in WALLS.items() if re.search(x,hay)),None)
 return {'blocked':bool(provider or wall or status in (403,429,503)),'httpStatus':status,'challenge':({'provider':provider,'requiresHuman':True} if provider else None),'wall':wall}
class HumanGate:
 def __init__(self): self.requests={}; self.cv=threading.Condition()
 def request(self,domain,reason):
  rid=uuid.uuid4().hex
  with self.cv:self.requests[rid]={'requestId':rid,'domain':domain,'reason':reason,'status':'waiting','createdAt':time.time()}
  return dict(self.requests[rid])
 def status(self,rid): return dict(self.requests.get(rid,{'requestId':rid,'status':'unknown'}))
 def can_mutate(self,domain): return not any(x['domain']==domain and x['status']=='waiting' for x in self.requests.values())
 def resume(self,rid):
  with self.cv:
   if rid in self.requests:self.requests[rid]['status']='resumed';self.cv.notify_all()
  return self.status(rid)
 def wait(self,rid,timeout=30):
  with self.cv:self.cv.wait_for(lambda:self.status(rid)['status']!='waiting',timeout)
  return self.status(rid)
