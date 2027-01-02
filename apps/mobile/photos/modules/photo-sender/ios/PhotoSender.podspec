Pod::Spec.new do |s|
  s.name           = 'PhotoSender'
  s.version        = '1.0.0'
  s.summary        = 'Sends photos to the Lar server, also while the Lar Photos app is not running.'
  s.license        = 'MIT'
  s.author         = 'Lar Photos'
  s.homepage       = 'https://github.com/lmdevv/lar'
  s.platforms      = { :ios => '17.0' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = '**/*.swift'
  s.libraries = 'sqlite3'
  s.frameworks = 'PhotosUI', 'Security'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES'
  }
end
