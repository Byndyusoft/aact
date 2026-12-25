workspace {
  model {
    properties {
      "structurizr.groupSeparator" "/"
    }
    group "Outer" {
      group "Inner" {
        shop = softwareSystem "Shop" {
          api = container "API" {
            group "Core" {
              load = component "Loader" {
                group "a.jar"
              }
              save = component "Saver"
            }
          }
        }
      }
      user = person "User"
    }
    user -> load "uses"
  }
}
