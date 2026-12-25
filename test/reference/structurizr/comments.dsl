workspace {
  !const BLUE #0000ff
  # a line comment, even with a \
  model { # behind the brace nothing is read {
    /* one line { */
    a = person "A" #internal
    /*
      x = person "No"
      # not the end */
      nor is this */ here
      /* one inside
      */
    */
    b = softwareSystem B "Runs" //cdn {
      description #1
      tags a #b /*c d*/
      properties {
        color #ff0000
        background #00ff00
        accent ${BLUE}
        path //srv/x
        glob /*
      }
      api = container API #2 \
        # hot
    } // the end of B }
    /* starts here, ends at the end of a line */ too */
    a -> b //cdn HTTPS
    a -> b "Reads" # /*
  } /* model */
}
