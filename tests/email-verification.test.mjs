import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import * as policy from '../src/emailVerification.ts';

test('safe error codes, cooldown and role', () => {
  assert.equal(policy.errorCode({code: 'auth/too-many-requests'}), 'auth/too-many-requests');
  assert.equal(policy.errorCode({code: 'token=private'}), 'unknown');
  assert.match(policy.verificationError({code:'auth/quota-exceeded'}), /auth\/quota-exceeded/);
  assert.equal(policy.remainingSeconds(60000, 1), 60);
  assert.equal(policy.remainingSeconds(60000, 60000), 0);
  assert.deepEqual(policy.newProfile('owner@example.com','date',{role:'admin',email:'other@example.com'}), {role:'user',email:'owner@example.com',createdAt:'date'});
});

for (const prefix of ['', 'exo-match-app/']) {
  const name = prefix || 'root';
  const src = readFileSync(new URL('../'+prefix+'src/App.tsx', import.meta.url), 'utf8');
  const helper = readFileSync(new URL('../'+prefix+'src/emailVerification.ts', import.meta.url), 'utf8');
  assert.equal(helper, readFileSync(new URL('../src/emailVerification.ts', import.meta.url), 'utf8'));
  const part = (from, to) => src.slice(src.indexOf('  const '+from+' ='), src.indexOf('  const '+to+' =',src.indexOf('  const '+from+' =')));
  const code = stripTypeScriptTypes(part('ensureUserProfile', 'handleOAuthLogin') + part('handleCheckVerification','handleResetPassword'));
  function harness({ mailError, dbError, existing, login = false, verified = false } = {}) {
    const calls = [];
    let message, profileError, busy, loginError, profile = existing;
    const user = {uid:'u',email:'user@example.com',emailVerified:verified,metadata:{creationTime:'2025-01-01'},reload:async()=>calls.push('reload'),getIdToken:async(force)=>calls.push(['refresh',force])};
    const values = {
      ...policy, auth:{currentUser:user}, db:{}, doc:()=>({}),
      runTransaction:async(_,fn)=>{calls.push('profile');if(dbError)throw {code:'permission-denied'};await fn({get:async()=>({exists:()=>!!profile}),set:(_,value)=>{profile=value;calls.push('write')}})},
      sendEmailVerification:async()=>{calls.push('mail');if(mailError)throw {code:mailError}},
      createUserWithEmailAndPassword:async()=>({user}),signInWithEmailAndPassword:async()=>({user}),
      verificationBusy:{current:false}, resendAttempts:{current:new Map()}, pendingProfile:{current:null},
      setResendUntil:()=>{},setVerificationClock:()=>{},setVerificationMessage:v=>{message=v},setProfileError:v=>{profileError=v},setLoginError:v=>{loginError=v},setIsLoggingIn:v=>{busy=v},
      checkUserAccess:async()=>calls.push('access'),
      isLoginMode:login,acceptTerms:true,loginPassword:'password',registerConfirmPassword:'password',loginEmail:' user@example.com ',
      registerFullName:'Name',registerOfficeName:'Office',registerProfession:'',registerPhone:'',registerAfm:'',requireInvoice:false,registerAddress:'',registerDoy:'',
      console:{warn:()=>{}}
    };
    const f = new Function(...Object.keys(values), code+'\nreturn {handleAuthAction,handleResendVerification,handleCheckVerification};')(...Object.values(values));
    return {...f, user,calls,state:()=>({message,profileError,busy,loginError,profile,language:values.auth.languageCode}), expire:()=>values.resendAttempts.current.clear()};
  }
  const event = {preventDefault(){}};
  test(name+': registration sends email and saves owner-bound user role',async()=>{
    const h=harness();await h.handleAuthAction(event);
    assert.deepEqual(h.calls.filter(c=>c==='mail'),['mail']);
    assert.equal(h.state().message.type,'success');
    assert.equal(h.state().profile.role,'user');
    assert.equal(h.state().profile.email,'user@example.com');
    assert.equal(h.state().profile.fullName,'Name');
    assert.equal(h.state().language,'el');
    assert.equal(h.state().busy,false);
  });
  test(name+': mail and profile failures are independent; resend respects cooldown',async()=>{
    const h=harness({mailError:'auth/too-many-requests'});await h.handleAuthAction(event);
    assert.equal(h.state().message.type,'error');
    assert.match(h.state().message.text,/auth\/too-many-requests/);
    assert.equal(h.state().profile.role,'user');
    await h.handleResendVerification();assert.equal(h.calls.filter(c=>c==='mail').length,1);
    h.expire();await h.handleResendVerification();assert.equal(h.calls.filter(c=>c==='mail').length,2);
    const failed=harness({dbError:true});await failed.handleAuthAction(event);
    assert.equal(failed.state().message.type,'success');
    assert.match(failed.state().profileError,/permission-denied/);
  });
  test(name+': existing unverified login can resend without overwriting profile',async()=>{
    const original={role:'admin',fullName:'Existing'};
    const h=harness({login:true,existing:original});await h.handleAuthAction(event);
    assert.equal(h.calls.includes('mail'),false);
    await h.handleResendVerification();assert.equal(h.calls.includes('mail'),true);
    assert.equal(h.calls.includes('write'),false);
    assert.equal(h.state().profile,original);
  });
  test(name+': verification requires server reload and token refresh',async()=>{
    const h=harness({login:true});await h.handleAuthAction(event);
    await h.handleCheckVerification();assert.equal(h.calls.includes('access'),false);
    h.user.emailVerified=true;await h.handleCheckVerification();
    assert.deepEqual(h.calls.find(c=>Array.isArray(c)),['refresh',true]);
    assert.equal(h.calls.includes('access'),true);
    assert.match(src,/if \(!user\.emailVerified\) \{ setAuthStatus\('UNVERIFIED_EMAIL'\)/);
    assert.match(src,/Επαναποστολή email επιβεβαίωσης/);
    assert.doesNotMatch(src,/Έχουμε στείλει ένα email επιβεβαίωσης/);
    const rules=readFileSync(new URL('../'+prefix+'firestore.rules',import.meta.url),'utf8');
    assert.match(rules,/function hasVerifiedEmail\(\)/);
    assert.match(rules,/request\.resource\.data\.email == request\.auth\.token\.email/);
    assert.match(rules,/match \/projects\/\{projectId\} \{\s*allow read: if hasVerifiedEmail\(\)/);
  });
}
