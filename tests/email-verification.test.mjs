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
  const code = stripTypeScriptTypes(part('clearRegistrationForm', 'calculatePasswordStrength') + part('handleLogout','handleResetPassword'));
  function harness({ mailError, dbError, existing, login = false, verified = false, newGoogleUser = false } = {}) {
    const calls = [];
    const cleared = {};
    let message, profileError, busy, loginError, profile = existing;
    const user = {uid:'u',email:'user@example.com',emailVerified:verified,metadata:{creationTime:'2025-01-01'},reload:async()=>calls.push('reload'),getIdToken:async(force)=>calls.push(['refresh',force])};
    const values = {
      ...policy, auth:{currentUser:user}, db:{}, doc:()=>({}),
      getDoc:async()=>{calls.push('read');if(dbError)throw {code:'unavailable'};return {exists:()=>!!profile}},
      GoogleAuthProvider:class {},getAdditionalUserInfo:()=>({isNewUser:newGoogleUser}),
      signInWithPopup:async()=>({user}),signOut:async()=>calls.push('logout'),
      afmRequest:{current:0},setCurrentView:()=>{},setAppMode:()=>{},
      ...Object.fromEntries(['setLoginPassword','setRegisterConfirmPassword','setRegisterFullName',
        'setRegisterOfficeName','setRegisterProfession','setRegisterPhone','setRegisterAfm',
        'setRequireInvoice','setRegisterAddress','setRegisterDoy','setAcceptTerms','setIsLoginMode',
        'setIsFetchingAfm','setLoginEmail'].map(key=>[key,v=>{cleared[key]=v}])),

      runTransaction:async(_,fn)=>{calls.push('profile');if(dbError)throw {code:'permission-denied'};await fn({get:async()=>({exists:()=>!!profile}),set:(_,value)=>{profile=value;calls.push('write')}})},
      sendEmailVerification:async()=>{calls.push('mail');if(mailError)throw {code:mailError}},
      createUserWithEmailAndPassword:async()=>({user}),signInWithEmailAndPassword:async()=>({user}),
      verificationBusy:{current:false}, resendAttempts:{current:new Map()}, pendingProfile:{current:null},
      setResendUntil:()=>{},setVerificationClock:()=>{},setVerificationMessage:v=>{message=v},saveError:v=>{profileError=v},setLoginError:v=>{loginError=v},setIsLoggingIn:v=>{busy=v},
      checkUserAccess:async()=>calls.push('access'),
      isLoginMode:login,acceptTerms:true,loginPassword:'password',registerConfirmPassword:'password',loginEmail:' user@example.com ',
      registerFullName:'Name',registerOfficeName:'Office',registerProfession:'',registerPhone:'',registerAfm:'',requireInvoice:false,registerAddress:'',registerDoy:'',
      console:{warn:()=>{}}
    };
    const f = new Function(...Object.keys(values), 'let profileError; const setProfileError = value => {profileError=value;saveError(value)};\n'+code+'\nreturn {handleAuthAction,handleResendVerification,handleCheckVerification,handleProfileRetry,handleLogout,handleOAuthLogin};')(...Object.values(values));
    return {...f, user,calls,cleared,auth:values.auth,reconnect:()=>{dbError=false},state:()=>({message,profileError,busy,loginError,profile,language:values.auth.languageCode}), expire:()=>values.resendAttempts.current.clear()};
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
    assert.match(failed.state().profileError.text,/permission-denied/);
  });
  test(name+': existing unverified login can resend without overwriting profile',async()=>{
    const original={role:'admin',fullName:'Existing'};
    const h=harness({login:true,existing:original});await h.handleAuthAction(event);
    assert.equal(h.calls.includes('mail'),false);
    await h.handleResendVerification();assert.equal(h.calls.includes('mail'),true);
    assert.equal(h.calls.includes('write'),false);
    assert.equal(h.state().profile,original);
  });
  test(name+': resend without a profile requires no database write or password reset',async()=>{
    const h=harness({login:true});await h.handleAuthAction(event);
    assert.deepEqual(h.calls,['read']);
    await Promise.all([h.handleResendVerification(), h.handleResendVerification()]);
    assert.deepEqual(h.calls,['read','reload','mail']);
    assert.equal(h.state().profile,undefined);
    assert.equal(h.state().message.type,'success');
    const done=harness({login:true,verified:true});await done.handleResendVerification();
    assert.equal(done.calls.includes('mail'),false);
    assert.equal(done.calls.includes('write'),false);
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
  test(name+': profile failure remains recoverable after verification without a second email',async()=>{
    const h=harness({dbError:true});await h.handleAuthAction(event);
    h.user.emailVerified=true;
    await h.handleCheckVerification();
    assert.equal(h.calls.includes('access'),true);
    assert.equal(h.state().profileError.uid,h.user.uid);
    assert.match(h.state().profileError.text,/permission-denied/);
    h.reconnect();await h.handleProfileRetry();
    assert.equal(h.state().profile.fullName,'Name');
    assert.equal(h.state().profileError,null);
    assert.equal(h.calls.filter(c=>c==='mail').length,1);
    assert.match(src,/\(authStatus === 'PAYWALL' \|\| authStatus === 'AUTHORIZED'\) && profileWarning/);
  });
  test(name+': verified accounts only create a missing profile after explicit action',async()=>{
    for (const google of [false,true]) {
      const h=harness({login:true,verified:true});
      if (google) await h.handleOAuthLogin(); else await h.handleAuthAction(event);
      assert.deepEqual(h.calls,['read']);
      assert.equal(h.state().profileError.basic,true);
      h.auth.currentUser={uid:'another-user'};
      await h.handleProfileRetry();
      assert.deepEqual(h.calls,['read']);
      h.auth.currentUser=h.user;
      await h.handleProfileRetry();
      assert.deepEqual(h.calls,['read','profile','write']);
      assert.equal(h.state().profile.role,'user');
      assert.equal(h.state().profileError,null);
    }
    const failed=harness({login:true,verified:true,dbError:true});
    await failed.handleAuthAction(event);
    assert.deepEqual(failed.calls,['read']);
    assert.match(failed.state().profileError.text,/unavailable/);
  });
  test(name+': new Google users recover profile failures, verified existing profiles stay unchanged',async()=>{
    const h=harness({newGoogleUser:true,verified:true,dbError:true});
    await h.handleOAuthLogin();assert.match(h.state().profileError.text,/permission-denied/);
    h.reconnect();await h.handleProfileRetry();
    assert.equal(h.state().profile.role,'user');
    assert.equal(h.calls.includes('mail'),false);
    const existing=harness({verified:true,existing:{role:'admin'}});
    await existing.handleOAuthLogin();
    assert.deepEqual(existing.calls,['read']);
    assert.equal(existing.state().profileError,null);
  });
  test(name+': signup and logout clear registration and billing inputs, timer stops at zero',async()=>{
    const h=harness();await h.handleAuthAction(event);
    for(const action of ['signup','logout']){
      if(action==='logout')await h.handleLogout();
      assert.equal(h.cleared.setRegisterConfirmPassword,'');
      assert.equal(h.cleared.setRegisterAfm,'');
      assert.equal(h.cleared.setRegisterPhone,'');
      assert.equal(h.cleared.setRegisterOfficeName,'');
      assert.equal(h.cleared.setRegisterDoy,'');
      assert.equal(h.cleared.setRegisterAddress,'');
      assert.equal(h.cleared.setAcceptTerms,false);
      assert.equal(h.cleared.setRequireInvoice,false);
      assert.equal(h.cleared.setIsLoginMode,true);
      for(const field of Object.keys(h.cleared)) delete h.cleared[field];
    }
    assert.match(src,/authStatus !== 'UNVERIFIED_EMAIL' \|\| !resendSeconds\) return;/);
    assert.doesNotMatch(src,/setInterval\(\(\) => setVerificationClock/);
  });

}
