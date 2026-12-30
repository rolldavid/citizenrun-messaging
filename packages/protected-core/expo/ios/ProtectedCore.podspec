Pod::Spec.new do |s|
  s.name = 'ProtectedCore'
  s.version = '0.0.0'
  s.summary = 'The core of protected chats, with its keys in the Keychain'
  s.license = 'Apache-2.0'
  s.author = 'CitizenRun'
  s.homepage = 'https://github.com/rolldavid/citizenrun-messaging'
  s.source = { git: '' }
  s.static_framework = true
  s.platforms = { ios: '16.4' }
  s.swift_version = '5.9'
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
  # Built by phone/build-ios.sh, never committed.
  s.vendored_frameworks = 'ProtectedCoreRust.xcframework'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
