import random,time
from collections import defaultdict,deque
from dataclasses import dataclass
class CircuitOpen(RuntimeError): pass
@dataclass
class Decision: allowed: bool; retry_after: float=0
class Humanizer:
 MODES={'off':(0,0),'fast':(.03,.1),'balanced':(.1,.35),'cautious':(.3,.9),'manual':(0,0)}
 def __init__(self,mode='balanced',seed=None,test_mode=False,sleeper=time.sleep,rate_per_minute=30):
  if mode not in self.MODES: raise ValueError('invalid mode')
  self.mode,self.rng,self.test_mode,self.sleep,self.rate=mode,random.Random(seed),test_mode,sleeper,rate_per_minute
  self.events=defaultdict(deque); self.failures=defaultdict(int); self.open_until={}
 def delays(self,count):
  a,b=self.MODES[self.mode]; return [round(self.rng.uniform(a,b),6) for _ in range(count)]
 def pause(self,domain):
  delay=self.delays(1)[0]
  if not self.test_mode and delay:self.sleep(delay)
  return delay
 def check(self,domain,now=None):
  now=time.time() if now is None else now
  if self.open_until.get(domain,0)>now: raise CircuitOpen(domain)
  q=self.events[domain]
  while q and q[0]<=now-60:q.popleft()
  if len(q)>=self.rate:return Decision(False,max(0,60-(now-q[0])))
  q.append(now); return Decision(True)
 def record_failure(self,domain,status,retry_after=None,now=None):
  if status not in (429,503): return
  now=time.time() if now is None else now; self.failures[domain]+=1
  if self.failures[domain]>=3:self.open_until[domain]=now+max(float(retry_after or 0),2**self.failures[domain])
