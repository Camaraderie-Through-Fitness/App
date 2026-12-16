// CTF app push notifications (web and Home Screen app). Firebase shows each notification and opens its link on tap.
importScripts(
  "https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js",
  "https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js"
);
firebase.initializeApp({
  apiKey: "AIzaSyDNCS79D0OQeMqCbBWDKwGaq4BsHZjY1Kw",
  authDomain: "ctf-community-app.firebaseapp.com",
  projectId: "ctf-community-app",
  storageBucket: "ctf-community-app.firebasestorage.app",
  messagingSenderId: "874517460510",
  appId: "1:874517460510:web:7b7081c79b8f71bda4600f"
});
firebase.messaging();
