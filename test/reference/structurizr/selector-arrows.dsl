workspace {
  model {
    p = person "P"
    s = softwareSystem "S" {
      a = container "A"
      b = container "B"
    }
    a -> p "Notifies"
    a -> b "Calls"
    !elements "element.type==Container->" {
      tags t1
    }
    !elements "->element.tag==Person" {
      tags t2
    }
    !relationships "element.parent==s -> element.parent==s" {
      tags t3
    }
    !relationships "*->element.type==Container" {
      tags t4
    }
  }
}
